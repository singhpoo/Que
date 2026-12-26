//! Multiplex independent agents over one Chromium debugging pipe.
//! A worker never has two batches in progress. The caller owns scheduling.
use super::*;
use std::io::Read;
use tokio::sync::mpsc;
use tokio::task::JoinSet;

const MAX_LINE: u64 = 512 * 1024;
const MAX_WORKERS: usize = 16;

struct Worker {
    pipe: Pipe,
    tabs: Tabs,
    agent: Agent,
    offline: bool,
    stopped: bool,
    metrics: metrics::Mode,
}
impl Worker {
    async fn dispose(&mut self) -> Result<()> {
        if let Some(context) = self
            .tabs
            .values()
            .next()
            .map(|tab| &tab.context)
            .or(self.pipe.starting_context.as_ref())
        {
            self.pipe
                .send(
                    "",
                    "Target.disposeBrowserContext",
                    json!({"browserContextId":context}),
                )
                .await?;
        }
        self.pipe.starting_context = None;
        self.tabs.clear();
        self.agent = Agent {
            return_changes: self.agent.return_changes,
            pause_window: self.agent.pause_window,
            ..Agent::default()
        };
        // Preserve the high watermark, so old refs cannot bind to the next job.
        self.pipe.clear_events();
        Ok(())
    }

    async fn batch(&mut self, src: &str) -> Result<V> {
        if src.trim() == "reset" {
            if self.agent.pending.is_some() {
                return Err("paused: cancel or resume before reset".into());
            }
            self.dispose().await?;
            return Ok(
                json!({"status":"DONE","reason":"","text":"","dispatched":false,
                "images":[],"executed":0,"inputs":0,"sentInputs":0,"remaining":0,"outcome":null}),
            );
        }
        if self.tabs.is_empty() {
            self.agent.windows.offline = self.offline;
            send(
                &mut self.pipe,
                &mut self.tabs,
                1,
                json!({"op":"open","width":1280,"height":720,
                "scale":1,"offline":self.offline}),
            )
            .await?;
        }
        let key = self.agent.windows.active.unwrap_or(1);
        self.agent
            .run(&mut self.pipe, &mut self.tabs, key, src)
            .await
    }

    async fn run(mut self, index: usize, mut request: V) -> (usize, Self, V) {
        let started = Instant::now();
        let mut result = match timeout(
            Duration::from_secs(15),
            self.batch(request["batch"].as_str().unwrap()),
        )
        .await
        {
            Ok(Ok(v)) => v,
            Ok(Err(e)) => {
                // Setup may have allocated a browser context before failing.
                if self.pipe.starting_context.is_some() {
                    self.stopped = true;
                    let _ = timeout(Duration::from_secs(1), self.dispose()).await;
                }
                json!({"status":"ERROR","reason":e.to_string()})
            }
            Err(_) => {
                // An unknown input outcome must never be replayed. Retire this
                // worker, leaving unrelated browser contexts usable.
                self.stopped = true;
                let _ = timeout(Duration::from_secs(1), self.dispose()).await;
                json!({"status":"ERROR","reason":"driver_timeout"})
            }
        };
        let elapsed = started.elapsed();
        let mode = self.metrics;
        if mode != metrics::Mode::Off {
            let batch = request["batch"].take();
            let measure = move || {
                result["metrics"] = mode.measure(batch.as_str().unwrap(), &result, elapsed);
                result
            };
            result = if mode == metrics::Mode::Tokens {
                // Tokenizing one large reply must not stall the browser event
                // loop for every other worker.
                tokio::task::spawn_blocking(measure)
                    .await
                    .expect("token counter")
            } else {
                measure()
            };
        }
        result["id"] = request["id"].take();
        result["worker"] = json!(index);
        (index, self, result)
    }
}

fn reject(request: &V, reason: &str) -> V {
    json!({"id":request["id"],"worker":request["worker"],"status":"ERROR","reason":reason})
}

fn validate(request: &V, workers: &[Option<Worker>]) -> std::result::Result<usize, &'static str> {
    if !request["id"].is_u64()
        && !request["id"]
            .as_str()
            .is_some_and(|id| !id.is_empty() && id.len() <= 128)
    {
        return Err("invalid_request_id");
    }
    let index = request["worker"]
        .as_u64()
        .filter(|&w| w < workers.len() as u64)
        .ok_or("invalid_worker")? as usize;
    if request["batch"]
        .as_str()
        .is_none_or(|v| v.trim().is_empty() || v.len() > 65536)
        || request.as_object().is_none_or(|m| m.len() != 3)
    {
        return Err("invalid_request");
    }
    let worker = workers[index].as_ref().ok_or("worker_busy")?;
    if worker.stopped {
        return Err("worker_stopped");
    }
    Ok(index)
}

// Keep blocking terminal I/O off the browser event loop. Limit both the
// encoded line and queued responses, including when the host stops reading.
pub(super) fn reader(capacity: usize) -> mpsc::Receiver<io::Result<Vec<u8>>> {
    let (tx, rx) = mpsc::channel(capacity);
    std::thread::spawn(move || input(tx));
    rx
}

fn input(tx: mpsc::Sender<io::Result<Vec<u8>>>) {
    let mut stdin = io::stdin().lock();
    loop {
        let mut buf = Vec::new();
        let result = match (&mut stdin).take(MAX_LINE + 1).read_until(b'\n', &mut buf) {
            Ok(0) => break,
            Ok(n) if n as u64 > MAX_LINE => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "worker envelope too large",
            )),
            Ok(_) => Ok(buf),
            Err(e) => Err(e),
        };
        let stop = result.is_err();
        if tx.blocking_send(result).is_err() || stop {
            break;
        }
    }
}
fn output(mut rx: mpsc::Receiver<V>) -> io::Result<()> {
    let mut out = io::BufWriter::new(io::stdout().lock());
    while let Some(value) = rx.blocking_recv() {
        serde_json::to_writer(&mut out, &value)?;
        out.write_all(b"\n")?;
        out.flush()?;
    }
    Ok(())
}

pub(super) async fn serve(
    count: usize,
    offline: bool,
    strict: bool,
    metrics: metrics::Mode,
    changes: bool,
    pause_window: u32,
    choices: Option<Vec<String>>,
) -> Result<()> {
    if !(1..=MAX_WORKERS).contains(&count) {
        return Err("workers must be between 1 and 16".into());
    }
    for key in [
        "BROWSER_PROFILE",
        "BROWSER_UPLOADS",
        "BROWSER_DOWNLOADS",
        "BROWSER_PORTABLE_ENGINE",
    ] {
        if std::env::var_os(key).is_some() {
            return Err(format!("--workers does not support {key}").into());
        }
    }
    let mut browser =
        Pipe::spawn(&std::env::var("CHROMIUM_PATH").map_err(|_| "set CHROMIUM_PATH")?)?;
    browser.choices = choices;
    let mut workers: Vec<_> = (0..count)
        .map(|i| {
            Some(Worker {
                pipe: browser.worker(i, count),
                tabs: Tabs::new(),
                agent: Agent {
                    return_changes: changes,
                    pause_window,
                    ..Agent::default()
                },
                offline,
                stopped: false,
                metrics,
            })
        })
        .collect();
    let mut input_rx = reader(count * 2);
    let (output_tx, rx) = mpsc::channel(count);
    let writer = std::thread::spawn(move || output(rx));
    let mut tasks = JoinSet::<(usize, Worker, V)>::new();
    let mut failed = false;
    let mut open = true;
    while open || !tasks.is_empty() {
        let reply = tokio::select! {
            biased;
            done=tasks.join_next(), if !tasks.is_empty()=>{
                let (index,worker,reply)=done.unwrap()?;
                workers[index]=Some(worker);
                reply
            }
            line=input_rx.recv(), if open=>{
                let Some(line)=line else {open=false;continue};
                let line=line?;
                let body=line.trim_ascii();
                if body==b"quit" {open=false;continue}
                if body.is_empty(){continue}
                match serde_json::from_slice::<V>(body){
                    Ok(request)=>match validate(&request,&workers){
                        Ok(index)=>{
                            let worker=workers[index].take().unwrap();
                            tasks.spawn_local(worker.run(index,request));
                            continue
                        },
                        Err(reason)=>reject(&request,reason)
                    }
                    Err(_)=>reject(&V::Null,"invalid_json")
                }
            }
        };
        failed |= failed_reply(&reply, strict);
        output_tx
            .send(reply)
            .await
            .map_err(|_| "worker stdout closed")?;
    }
    drop(output_tx);
    browser.close().await;
    writer.join().map_err(|_| "worker writer exited")??;
    if failed || workers.iter().flatten().any(|w| w.agent.pending.is_some()) {
        return Err("workers ended with errors or a pending batch".into());
    }
    Ok(())
}
