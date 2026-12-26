use command_fds::{CommandFdExt, FdMapping};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet},
    io::Write,
    os::unix::net::UnixStream,
    process::{Child, Command, Stdio},
    rc::{Rc, Weak},
    time::Duration,
};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream as Socket;
use tokio::sync::{Notify, mpsc, oneshot};
pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
type Reply = std::result::Result<(Value, usize), String>;
type Inbox = Rc<RefCell<Events>>;

// A numeric execution context can be reused by a different renderer.
// Native evaluations always name the verified isolated world by unique ID.
// The optional portable bridge has its own monotonically increasing epoch.
pub enum World {
    Isolated(String),
    Portable(i64),
}
impl World {
    pub fn select(&self, params: &mut Value) {
        match self {
            World::Isolated(key) => params["uniqueContextId"] = json!(key),
            World::Portable(epoch) => params["contextId"] = json!(epoch),
        }
    }
}

#[derive(Default)]
struct Navigation {
    frame: String,
    loader: String,
    generation: u64,
    // Includes same-document history changes. Keep loader generation
    // independent so a fragment change can never complete a reload.
    history_revision: u64,
    // A hint for a rare history check. Never retain the page URL here.
    blank: bool,
    dom: bool,
    loaded: bool,
}

pub enum Load<'a> {
    Navigate { loader: &'a str, dom: bool },
    Reload { previous: &'a str },
    Replacement { previous: &'a str },
}

impl Navigation {
    fn satisfies(&self, frame: &str, before: u64, goal: &Load<'_>) -> bool {
        if self.frame != frame {
            return false;
        }
        match *goal {
            // A second main-frame commit can be a page-script redirect.
            Load::Navigate { loader, dom } => {
                (self.loader == loader || self.generation > before + 1)
                    && (self.loaded || (dom && self.dom))
            }
            // Page.reload returns no new loader. Never accept a late load
            // from the previous document, or DOMContentLoaded alone.
            Load::Reload { previous } => {
                self.generation > before && self.loader != previous && self.loaded
            }
            // A commit proves the old observation world was replaced. This is
            // enough to re-read and pause, never to declare the page ready.
            Load::Replacement { previous } => {
                !previous.is_empty() && !self.loader.is_empty() && self.loader != previous
            }
        }
    }
}

#[derive(Default)]
pub struct Events {
    navigation: HashMap<String, Navigation>,
    worlds: HashMap<String, HashMap<i64, (String, String)>>,
    changed: Rc<Notify>,
    pub diagnostics: crate::diagnostics::Log,
    dialogs: HashMap<String, Value>,
    popups: HashSet<String>,
}

// One independent state machine per worker. Only the transport and Chromium
// process are shared. Events and held steps stay with the originating context.
pub struct Pipe {
    pub next_ref: Option<u64>,
    // None is off. An empty list matches any native dropdown.
    pub choices: Option<Vec<String>>,
    pub starting_context: Option<String>,
    pub stride: u64,
    pub workflow: crate::workflow::Options,
    pub inbox: Inbox,
    connection: Rc<Connection>,
}

struct Connection {
    process: RefCell<Child>,
    _profile: TempDir,
    trace: Option<RefCell<std::io::BufWriter<std::fs::File>>>,
    id: Cell<u64>,
    state: Rc<RefCell<Registry>>,
    out: mpsc::UnboundedSender<Vec<u8>>,
    io: tokio::task::JoinHandle<()>,
}

struct Pending {
    owner: Inbox,
    session: String,
    attach: bool,
    method: String,
    reply: oneshot::Sender<Reply>,
}
#[derive(Default)]
struct Registry {
    pending: HashMap<u64, Pending>,
    sessions: HashMap<String, Weak<RefCell<Events>>>,
}

// Dropping an awaiting future on timeout must not leave its ID live or allow
// a delayed response to satisfy a later request.
struct Registration<'a>(&'a RefCell<Registry>, u64);
impl Drop for Registration<'_> {
    fn drop(&mut self) {
        self.0.borrow_mut().pending.remove(&self.1);
    }
}
impl Registry {
    fn receive(&mut self, mut msg: Value, size: usize) {
        if let Some(id) = msg["id"].as_u64() {
            let Some(p) = self.pending.remove(&id) else {
                return;
            };
            let result = if msg["error"].is_null() {
                if p.attach
                    && let Some(session) = msg["result"]["sessionId"].as_str()
                {
                    self.sessions
                        .insert(session.to_owned(), Rc::downgrade(&p.owner));
                }
                Ok((msg["result"].take(), size))
            } else {
                Err(format!("{}: {}", p.method, msg["error"]["message"]))
            };
            let _ = p.reply.send(result);
            return;
        }
        let method = msg["method"].as_str().unwrap_or_default();
        if method == "Target.detachedFromTarget" {
            if let Some(session) = msg["params"]["sessionId"].as_str()
                && let Some(inbox) = self.sessions.remove(session).and_then(|s| s.upgrade())
            {
                // No response is guaranteed after detachment. Unblock only
                // operations on this session and ignore any late replies.
                self.pending.retain(|_, p| p.session != session);
                let mut events = inbox.borrow_mut();
                events.dialogs.remove(session);
                events.popups.remove(session);
                events.navigation.remove(session);
                events.worlds.remove(session);
                events.changed.notify_waiters();
            }
            return;
        }
        let Some(s) = msg["sessionId"].as_str() else {
            return;
        };
        let Some(owner) = self.sessions.get(s).and_then(Weak::upgrade) else {
            return;
        };
        let mut events = owner.borrow_mut();
        events.diagnostics.record(&msg);
        match method {
            "Runtime.executionContextCreated" => {
                let ctx = &msg["params"]["context"];
                if ctx["name"] == "que"
                    && ctx["auxData"]["type"] == "isolated"
                    && let (Some(id), Some(key), Some(frame)) = (
                        ctx["id"].as_i64(),
                        ctx["uniqueId"].as_str(),
                        ctx["auxData"]["frameId"].as_str(),
                    )
                {
                    events
                        .worlds
                        .entry(s.to_owned())
                        .or_default()
                        .insert(id, (key.to_owned(), frame.to_owned()));
                }
            }
            "Runtime.executionContextsCleared" => {
                events.worlds.remove(s);
            }
            "Runtime.executionContextDestroyed" => {
                if let Some(worlds) = events.worlds.get_mut(s)
                    && let Some(id) = msg["params"]["executionContextId"].as_i64()
                {
                    worlds.remove(&id);
                }
            }
            "Page.frameNavigated" => {
                let frame = &msg["params"]["frame"];
                if frame["parentId"].is_null()
                    && let (Some(id), Some(loader)) =
                        (frame["id"].as_str(), frame["loaderId"].as_str())
                {
                    let nav = events.navigation.entry(s.to_owned()).or_default();
                    *nav = Navigation {
                        frame: id.to_owned(),
                        loader: loader.to_owned(),
                        generation: nav.generation + 1,
                        history_revision: nav.history_revision + 1,
                        blank: frame["url"] == "about:blank",
                        ..Default::default()
                    };
                    events.changed.notify_waiters();
                }
            }
            "Page.navigatedWithinDocument" => {
                if let Some(nav) = events.navigation.get_mut(s)
                    && msg["params"]["frameId"] == nav.frame
                {
                    nav.history_revision += 1;
                    nav.blank = msg["params"]["url"] == "about:blank";
                    events.changed.notify_waiters();
                }
            }
            "Page.lifecycleEvent" => {
                let p = &msg["params"];
                if let Some(nav) = events.navigation.get_mut(s)
                    && p["frameId"] == nav.frame
                    && p["loaderId"] == nav.loader
                {
                    match p["name"].as_str() {
                        Some("DOMContentLoaded") => nav.dom = true,
                        Some("load") => nav.loaded = true,
                        _ => return,
                    }
                    events.changed.notify_waiters();
                }
            }
            "Page.javascriptDialogOpening" => {
                events.changed.notify_waiters();
                let p = &msg["params"];
                events.dialogs.insert(
                    s.to_owned(),
                    json!({"kind":p["type"],"message":p["message"]}),
                );
                // Chromium can defer the command reply until a dialog is
                // answered. Interrupt this session only, never another tab.
                self.pending
                    .retain(|_, q| q.session != s || q.method == "Page.handleJavaScriptDialog");
            }
            "Page.javascriptDialogClosed" => {
                events.dialogs.remove(s);
            }
            "Page.windowOpen" => {
                events.popups.insert(s.to_owned());
            }
            _ => {}
        }
    }
}

async fn read_replies(rx: Socket, state: &RefCell<Registry>) -> Result<()> {
    let mut reader = BufReader::new(rx);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        (&mut reader)
            .take(16 * 1024 * 1024)
            .read_until(0, &mut buf)
            .await?;
        if buf.pop() != Some(0) {
            return Err("browser disconnected or frame too large".into());
        }
        let msg = serde_json::from_slice(&buf)?;
        state.borrow_mut().receive(msg, buf.len() + 1);
    }
}

async fn write_requests(mut tx: Socket, mut out: mpsc::UnboundedReceiver<Vec<u8>>) -> Result<()> {
    while let Some(mut frame) = out.recv().await {
        // Coalesce commands already available in this event loop tick.
        // Never delay a command to wait for another worker.
        while frame.len() < 256 * 1024 {
            match out.try_recv() {
                Ok(next) => frame.extend_from_slice(&next),
                Err(_) => break,
            }
        }
        tx.write_all(&frame).await?;
    }
    Ok(())
}

impl Pipe {
    pub fn spawn(binary: &str) -> Result<Self> {
        let workflow = crate::workflow::Options::from_env()?;
        let trace = std::env::var_os("BROWSER_TRACE")
            .map(|p| {
                std::fs::File::options()
                    .create_new(true)
                    .write(true)
                    .open(p)
                    .map(std::io::BufWriter::new)
            })
            .transpose()?;
        let profile = tempfile::Builder::new().prefix("que-").tempdir()?;
        let (tx, r) = UnixStream::pair()?;
        let (w, rx) = UnixStream::pair()?;
        tx.set_nonblocking(true)?;
        rx.set_nonblocking(true)?;
        let mut cmd = Command::new(binary);
        // Ephemeral automation profiles must not ask macOS for access to
        // Chromium Safe Storage. Leave existing persistent profiles alone.
        #[cfg(target_os = "macos")]
        if !workflow.persistent() {
            cmd.arg("--use-mock-keychain");
        }
        cmd.args([
            "--headless",
            "--remote-debugging-pipe",
            "--no-first-run",
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-sync",
            "--disable-default-apps",
            "--no-default-browser-check",
        ])
        .arg(format!(
            "--user-data-dir={}",
            workflow.user_data_dir(profile.path()).display()
        ))
        .arg("about:blank")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .fd_mappings(vec![
            FdMapping {
                parent_fd: r.into(),
                child_fd: 3,
            },
            FdMapping {
                parent_fd: w.into(),
                child_fd: 4,
            },
        ])?;
        let rx = Socket::from_std(rx)?;
        let tx = Socket::from_std(tx)?;
        let process = cmd.spawn()?;
        let state = Rc::new(RefCell::new(Registry::default()));
        let events = state.clone();
        // The number of in-flight commands is bounded by the worker limit.
        // A single writer owns the stream across cancellations and partial writes.
        let (out, input) = mpsc::unbounded_channel();
        let io = tokio::task::spawn_local(async move {
            let result = tokio::select! {
                r=read_replies(rx,&events)=>r,
                r=write_requests(tx,input)=>r,
            };
            let reason = result
                .err()
                .map(|e| e.to_string())
                .unwrap_or_else(|| "browser closed".to_owned());
            let mut registry = events.borrow_mut();
            for (_, p) in registry.pending.drain() {
                let _ = p.reply.send(Err(reason.clone()));
            }
            for (_, weak) in registry.sessions.drain() {
                if let Some(inbox) = weak.upgrade() {
                    inbox.borrow().changed.notify_waiters();
                }
            }
        });
        Ok(Self {
            next_ref: None,
            choices: None,
            starting_context: None,
            stride: 1,
            workflow,
            inbox: Inbox::default(),
            connection: Rc::new(Connection {
                process: RefCell::new(process),
                _profile: profile,
                trace: trace.map(RefCell::new),
                id: Cell::new(0),
                out,
                state,
                io,
            }),
        })
    }

    pub fn worker(&self, worker: usize, count: usize) -> Self {
        Self {
            next_ref: Some(worker as u64),
            choices: self.choices.clone(),
            starting_context: None,
            stride: count as u64,
            workflow: Default::default(),
            inbox: Inbox::default(),
            connection: self.connection.clone(),
        }
    }
    pub fn clear_events(&mut self) {
        self.inbox = Inbox::default();
        self.connection
            .state
            .borrow_mut()
            .sessions
            .retain(|_, s| s.strong_count() != 0);
    }

    /// A frame can keep its target ID across a renderer swap. Reuse only
    /// a session still registered to this worker's current event inbox.
    pub fn owns_live_session(&self, session: &str) -> bool {
        self.connection
            .state
            .borrow()
            .sessions
            .get(session)
            .and_then(Weak::upgrade)
            .is_some_and(|owner| Rc::ptr_eq(&owner, &self.inbox))
    }

    pub fn world(&self, session: &str, id: i64, frame: &str) -> Result<World> {
        if std::env::var_os("BROWSER_PORTABLE_ENGINE").is_some() {
            return Ok(World::Portable(id));
        }
        let events = self.inbox.borrow();
        let (key, owner) = events
            .worlds
            .get(session)
            .and_then(|worlds| worlds.get(&id))
            .ok_or("isolated context unavailable")?;
        if owner != frame {
            return Err("isolated context frame mismatch".into());
        }
        Ok(World::Isolated(key.clone()))
    }

    pub fn generation(&self, session: &str) -> u64 {
        self.inbox
            .borrow()
            .navigation
            .get(session)
            .map_or(0, |n| n.generation)
    }

    pub fn blank_revision(&self, session: &str) -> Option<u64> {
        let events = self.inbox.borrow();
        let nav = events.navigation.get(session)?;
        nav.blank.then_some(nav.history_revision)
    }

    pub fn history_state(&self, session: &str) -> (u64, bool) {
        self.inbox
            .borrow()
            .navigation
            .get(session)
            .map_or((0, false), |n| (n.history_revision, n.loaded))
    }

    // A navigation or its load may have arrived during a browser command.
    // Wake early on those events. Keep a bounded fallback for restored
    // documents, child-only entries and engines with no lifecycle stream.
    pub async fn wait_history(&self, session: &str, state: (u64, bool), loading: bool) {
        if self.history_state(session) != state {
            return;
        }
        let changed = self.inbox.borrow().changed.clone();
        let delay = if loading && !state.1 { 100 } else { 10 };
        let _ = tokio::time::timeout(Duration::from_millis(delay), changed.notified()).await;
    }

    // Chromium can reject an in-flight read just before the corresponding
    // commit event. The old loader identifies the observed document even
    // when the event arrived before we noticed the error.
    pub async fn replaced(&self, session: &str, frame: &str, previous: &str) -> bool {
        let commit = self.ready(session, frame, 0, Load::Replacement { previous });
        matches!(
            tokio::time::timeout(Duration::from_millis(250), commit).await,
            Ok(Ok(()))
        )
    }

    // The event can arrive before the command replies. Read the retained
    // state first, then await a notification on the same local event loop.
    pub async fn ready(&self, s: &str, frame: &str, before: u64, goal: Load<'_>) -> Result<()> {
        let changed = self.inbox.borrow().changed.clone();
        loop {
            if self.has_dialog(s) {
                return Err("dialog".into());
            }
            if !self.owns_live_session(s) {
                return Err("page disconnected".into());
            }
            if let Some(nav) = self.inbox.borrow().navigation.get(s)
                && nav.satisfies(frame, before, &goal)
            {
                return Ok(());
            }
            changed.notified().await;
        }
    }

    pub fn has_dialog(&self, s: &str) -> bool {
        self.inbox.borrow().dialogs.contains_key(s)
    }
    pub fn dialog(&self, s: &str) -> Option<Value> {
        self.inbox.borrow().dialogs.get(s).cloned()
    }
    pub fn clear_dialog(&self, s: &str) {
        self.inbox.borrow_mut().dialogs.remove(s);
    }
    pub fn take_popup(&self, s: &str) -> bool {
        self.inbox.borrow_mut().popups.remove(s)
    }

    pub async fn send(&self, s: &str, method: &str, params: Value) -> Result<Value> {
        let c = &self.connection;
        let id = c.id.get() + 1;
        c.id.set(id);
        if c.trace.is_none() {
            return self.exchange(id, s, method, params).await.map(|(v, _)| v);
        }
        // Only operation categories, never URLs, expressions or page values.
        let label = match params["expression"].as_str() {
            Some(x) if x.starts_with("surface.") => match x.split('(').next().unwrap() {
                "surface.read" => "read",
                "surface.take" => "take",
                "surface.probe" => "probe",
                "surface.afterFrame" => "parent",
                "surface.target" => "target",
                "surface.wait" => "wait",
                "surface.edit" => "edit",
                "surface.semantic" => "semantic",
                _ => "surface",
            },
            Some(x) if x.contains("requestAnimationFrame") => "paint",
            Some(_) => "other",
            None => match params["type"].as_str() {
                Some("mouseMoved") => "move",
                Some("mousePressed") => "down",
                Some("mouseReleased") => "up",
                _ => "-",
            },
        };

        let start = std::time::Instant::now();
        // Attribute only the matched reply. A shared byte counter would
        // double-count data whenever independent RPCs overlap.
        let r = self.exchange(id, s, method, params).await;
        if let Some(trace) = &c.trace {
            let _ = writeln!(
                trace.borrow_mut(),
                "{id},{method},{label},{},{},{}",
                start.elapsed().as_micros(),
                r.as_ref().map_or(0, |(_, size)| *size),
                r.is_ok()
            );
        }
        r.map(|(v, _)| v)
    }

    async fn exchange(
        &self,
        id: u64,
        s: &str,
        method: &str,
        params: Value,
    ) -> Result<(Value, usize)> {
        let mut req = json!({"id":id,"method":method,"params":params});
        if !s.is_empty() {
            req["sessionId"] = json!(s)
        }
        let mut data = serde_json::to_vec(&req)?;
        data.push(0);
        let (reply, rx) = oneshot::channel();
        let link = &self.connection;
        link.state.borrow_mut().pending.insert(
            id,
            Pending {
                owner: self.inbox.clone(),
                session: s.to_owned(),
                method: method.to_owned(),
                attach: method == "Target.attachToTarget",
                reply,
            },
        );
        let _registration = Registration(&link.state, id);
        link.out.send(data).map_err(|_| "browser disconnected")?;
        match rx.await {
            Ok(reply) => reply.map_err(Into::into),
            Err(_) if self.has_dialog(s) => Err("dialog".into()),
            Err(_) => Err("browser disconnected".into()),
        }
    }

    pub async fn close(&mut self) {
        let _ = tokio::time::timeout(
            Duration::from_millis(600),
            self.send("", "Browser.close", json!({})),
        )
        .await;
        for _ in 0..20 {
            if self
                .connection
                .process
                .borrow_mut()
                .try_wait()
                .ok()
                .flatten()
                .is_some()
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    }
}
impl Drop for Connection {
    fn drop(&mut self) {
        self.io.abort();
        let _ = self.process.get_mut().kill();
        let _ = self.process.get_mut().wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn observation_recovery_requires_a_different_known_main_loader() {
        let mut page = Navigation {
            frame: "main".into(),
            loader: "initial".into(),
            ..Default::default()
        };
        let replacement = Load::Replacement {
            previous: "initial",
        };
        page.history_revision += 1;
        assert!(!page.satisfies("main", 0, &replacement));
        page.loader.clear();
        assert!(!page.satisfies("main", 0, &replacement));
        page.loader = "second".into();
        assert!(!page.satisfies("child", 0, &replacement));
        assert!(!page.satisfies("main", 0, &Load::Replacement { previous: "" }));
        assert!(page.satisfies("main", 0, &replacement));
        assert!(!page.satisfies(
            "main",
            0,
            &Load::Reload {
                previous: "initial"
            }
        ));
    }

    #[test]
    fn reload_requires_a_new_matching_main_frame_load() {
        let inbox = Inbox::default();
        let mut registry = Registry::default();
        for session in ["active", "other"] {
            registry
                .sessions
                .insert(session.into(), Rc::downgrade(&inbox));
        }
        let mut event = |s: &str, method: &str, params: Value| {
            registry.receive(json!({"sessionId":s,"method":method,"params":params}), 0);
        };
        let commit = |loader: &str| json!({"frame":{"id":"root","loaderId":loader}});
        let load =
            |frame: &str, loader: &str| json!({"frameId":frame,"loaderId":loader,"name":"load"});
        event("active", "Page.frameNavigated", commit("old"));
        event("active", "Page.lifecycleEvent", load("root", "old"));
        let before = inbox.borrow().navigation["active"].generation;
        let ready = || {
            inbox.borrow().navigation["active"].satisfies(
                "root",
                before,
                &Load::Reload { previous: "old" },
            )
        };
        assert!(!ready());
        let same = |frame: &str| json!({"frameId":frame,"navigationType":"historyApi"});
        let revision = inbox.borrow().navigation["active"].history_revision;
        event("active", "Page.navigatedWithinDocument", same("child"));
        event("other", "Page.navigatedWithinDocument", same("root"));
        assert_eq!(
            inbox.borrow().navigation["active"].history_revision,
            revision
        );
        event("active", "Page.navigatedWithinDocument", same("root"));
        assert_eq!(
            inbox.borrow().navigation["active"].history_revision,
            revision + 1
        );
        assert_eq!(inbox.borrow().navigation["active"].generation, before);
        assert!(!ready());
        event("active", "Page.frameNavigated", commit("old"));
        event("active", "Page.lifecycleEvent", load("root", "old"));
        assert!(!ready());
        event("active", "Page.frameNavigated", commit("new"));
        event(
            "active",
            "Page.frameNavigated",
            json!({"frame":{"id":"child","parentId":"root","loaderId":"x"}}),
        );
        event("other", "Page.frameNavigated", commit("new"));
        event("other", "Page.lifecycleEvent", load("root", "new"));
        event("active", "Page.lifecycleEvent", load("root", "old"));
        event("active", "Page.lifecycleEvent", load("child", "new"));
        event(
            "active",
            "Page.lifecycleEvent",
            json!({"frameId":"root","loaderId":"new","name":"DOMContentLoaded"}),
        );
        assert!(!ready());
        event("active", "Page.lifecycleEvent", load("root", "new"));
        assert!(ready());
        // A second commit before the command reply invalidates this load.
        event("active", "Page.frameNavigated", commit("redirect"));
        event("active", "Page.lifecycleEvent", load("root", "new"));
        assert!(!ready());
        event("active", "Page.lifecycleEvent", load("root", "redirect"));
        assert!(ready());
    }
}
