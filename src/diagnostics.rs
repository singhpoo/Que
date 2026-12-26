//! Bounded, opt-in metadata for an agent. Never store raw protocol messages.
use super::{Pipe, Result, V, json};
use std::collections::VecDeque;

const CAPACITY: usize = 128;

struct Entry {
    session: String,
    channel: &'static str,
    row: V,
}

pub struct Log {
    enabled: bool,
    text: bool,
    events: VecDeque<Entry>,
    dropped: u64,
}

impl Default for Log {
    fn default() -> Self {
        let flag = |name| std::env::var_os(name).is_some_and(|x| x == "1");
        Self {
            enabled: flag("BROWSER_INSPECT"),
            text: flag("BROWSER_CONSOLE_TEXT"),
            events: VecDeque::new(),
            dropped: 0,
        }
    }
}

fn prefix(value: &V, n: usize) -> String {
    value.as_str().unwrap_or("").chars().take(n).collect()
}

// Chromium serializes request URLs before emitting network events. Keep only
// the HTTP(S) authority, discarding even that for unusual/opaque schemes.
fn origin(value: &V) -> String {
    let url = value.as_str().unwrap_or("");
    if let Some((scheme @ ("https" | "http"), rest)) = url.split_once("://") {
        let authority = rest.split(['/', '?', '#', '\\']).next().unwrap_or("");
        let host = authority.rsplit('@').next().unwrap_or("");
        if !host.is_empty()
            && host.len() <= 255
            && host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".:-[]_".contains(&b))
        {
            return format!("{scheme}://{host}");
        }
    }
    "opaque".into()
}

impl Log {
    pub fn record(&mut self, msg: &V) {
        if !self.enabled {
            return;
        }
        let Some(session) = msg["sessionId"].as_str() else {
            return;
        };
        let p = &msg["params"];
        let request_id = || prefix(&p["requestId"], 48);
        let (channel, row) = match msg["method"].as_str() {
            Some("Network.requestWillBeSent") => {
                let req = &p["request"];
                let method = req["method"]
                    .as_str()
                    .filter(|m| {
                        matches!(
                            *m,
                            "GET" | "HEAD" | "POST" | "PUT" | "DELETE" | "OPTIONS" | "PATCH"
                        )
                    })
                    .unwrap_or("OTHER");
                (
                    "network",
                    json!({"event":"request","id":request_id(),"method":method,
                    "origin":origin(&req["url"]),"type":prefix(&p["type"],32)}),
                )
            }
            Some("Network.responseReceived") => {
                let res = &p["response"];
                (
                    "network",
                    json!({"event":"response","id":request_id(),
                    "status":res["status"].as_u64(),"origin":origin(&res["url"])}),
                )
            }
            Some("Network.loadingFailed") => (
                "network",
                json!({"event":"failed",
                "id":request_id(),"canceled":p["canceled"]==true,"type":prefix(&p["type"],32)}),
            ),
            Some("Runtime.consoleAPICalled") => {
                let args = p["args"].as_array().map(Vec::as_slice).unwrap_or_default();
                let mut item = json!({"level":prefix(&p["type"],32),"argc":args.len()});
                if self.text {
                    // Extra host consent allows just the first string, never
                    // object previews, remote handles or stack traces.
                    if let Some(arg) = args.first().filter(|a| a["type"] == "string") {
                        item["text"] = json!(prefix(&arg["value"], 200));
                    }
                }
                ("console", item)
            }
            Some("Runtime.exceptionThrown") => ("console", json!({"level":"exception"})),
            _ => return,
        };
        if self.events.len() == CAPACITY {
            self.events.pop_front();
            self.dropped += 1;
        }
        self.events.push_back(Entry {
            session: session.to_owned(),
            channel,
            row,
        });
    }

    fn drain(&mut self, session: &str, channel: &str) -> V {
        let mut items = vec![];
        self.events.retain_mut(|entry| {
            if entry.session == session && entry.channel == channel {
                items.push(entry.row.take());
                false
            } else {
                true
            }
        });
        json!({"events":items,"dropped_total":self.dropped})
    }
}

pub async fn attach(c: &Pipe, session: &str, offline: bool) -> Result<()> {
    let inspect = c.inbox.borrow().diagnostics.enabled;
    if inspect || offline {
        c.send(session, "Network.enable", json!({})).await?;
    }
    if offline {
        c.send(
            session,
            "Network.emulateNetworkConditions",
            json!({"offline":true,"latency":0,"downloadThroughput":-1,"uploadThroughput":-1}),
        )
        .await?;
    }
    Ok(())
}

pub async fn read(c: &mut Pipe, session: &str, channel: &str) -> Result<String> {
    if !c.inbox.borrow().diagnostics.enabled {
        return Err("inspection disabled, launch with BROWSER_INSPECT=1".into());
    }
    // Pump queued events without evaluating page code.
    c.send(session, "Page.getFrameTree", json!({})).await?;
    let body = c.inbox.borrow_mut().diagnostics.drain(session, channel);
    Ok(format!("{} {}", channel.to_ascii_uppercase(), body))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn log() -> Log {
        Log {
            enabled: true,
            text: false,
            ..Log::default()
        }
    }

    #[test]
    fn network_omits_credentials_and_payloads() {
        let mut log = log();
        log.record(&json!({"sessionId":"a","method":"Network.requestWillBeSent","params":{
            "requestId":"1","request":{"url":"https://user:secret@example.com:80/secret?key=secret#secret",
            "method":"POST","postData":"secret","headers":{"Authorization":"secret"}}}}));
        log.record(
            &json!({"sessionId":"a","method":"Network.requestWillBeSent",
            "params":{"request":{"method":"secret"}}}),
        );
        let body = log.drain("a", "network");
        assert_eq!(body["events"][0]["method"], "POST");
        assert_eq!(body["events"][1]["method"], "OTHER");
        assert_eq!(body["events"][0]["origin"], "https://example.com:80");
        assert!(!body.to_string().contains("secret"));
        assert_eq!(origin(&json!("data:text/plain,secret")), "opaque");
        assert_eq!(origin(&json!("file:///secret")), "opaque");
    }

    #[test]
    fn limit_is_shared_but_reads_are_scoped() {
        let mut log = log();
        let mut message = json!({"sessionId":"a","method":"Runtime.consoleAPICalled",
             "params":{"type":"warn","args":[{"type":"string","value":"secret"}]}});
        for _ in 0..=CAPACITY {
            log.record(&message);
        }
        message["sessionId"] = json!("b");
        log.record(&message);
        let a = log.drain("a", "console");
        assert_eq!(a["dropped_total"], 2);
        assert_eq!(a["events"].as_array().unwrap().len(), CAPACITY - 1);
        assert!(!a.to_string().contains("secret"));
        assert_eq!(log.drain("a", "console")["events"], json!([]));
        assert_eq!(log.drain("b", "console")["events"][0]["argc"], 1);
        log.enabled = false;
        log.record(&message);
        assert!(log.events.is_empty());
    }
}
