use super::*;
use std::collections::VecDeque;
type Tabs = HashMap<u64, Tab>;

// A deliberately partial, unordered starting point for known tasks. The
// complete index still drives guards, queries, and every subsequent change.
pub(super) fn brief(view: &mut View, result: &mut V) {
    let count = view.rows.len();
    if count <= 32 {
        result["nodes"] = V::Array(view.rows.clone());
        return;
    }
    let mut quota = [8, 6, 8, 4, 3, 3];
    let mut controls = 0;
    let mut links = 0;
    // Sample before cloning. The remaining rows are already owned by the
    // complete index and never need a second serialized representation.
    let rows: Vec<V> = view
        .rows
        .iter()
        .filter(|n| {
            let role = n["role"].as_str().unwrap_or("");
            if n["action"] == true {
                controls += 1;
            }
            if role == "link" {
                links += 1;
            }
            let category = match role {
                "dialog" | "alertdialog" | "alert" | "status" | "frame" | "panel" => 0,
                _ if n["focus"] == true => 0,
                "heading" => 1,
                "link" => 3,
                "form" | "navigation" | "table" | "region" => 4,
                _ if n["action"] == true => 2,
                "text" if !n["name"].as_str().unwrap_or_default().is_empty() => 5,
                _ => return false,
            };
            if quota[category] == 0 {
                return false;
            }
            quota[category] -= 1;
            true
        })
        .cloned()
        .collect();
    let visible: HashSet<_> = rows.iter().map(id).collect();
    let mut omitted: HashMap<u64, Option<V>> = view
        .rows
        .iter()
        .filter(|r| !visible.contains(&id(r)) && r["value"].is_null() && r["masked"].is_null())
        .map(|r| (id(r), None))
        .collect();
    for row in rows.iter() {
        if let Some(parent) = row["parent"].as_u64() {
            omitted.remove(&parent);
        }
    }
    view.brief = Some(omitted);
    let shown = rows.len();
    result["nodes"] = V::Array(rows);
    result["brief"] = json!({"indexed":count,"shown":shown,"actions":controls,"links":links});
}
// Once a query names an omitted row, keep its future hide/restore events.
fn remember(view: &mut View, result: &V) {
    if let Some(omitted) = &mut view.brief {
        let mut show = |row: &V| {
            for key in ["id", "parent"] {
                if let Some(k) = row[key].as_u64() {
                    omitted.remove(&k);
                }
            }
        };
        show(&result["query"]);
        for rows in [&result["query"]["hits"], &result["upsert"]] {
            if let Some(rows) = rows.as_array() {
                rows.iter().for_each(&mut show);
            }
        }
    }
}
// Fold only plain, non-interactive table rows on explicit request. The
// underlying view stays complete so row lookup and wait still see the data.
fn outline(view: &mut View, result: &mut V) {
    let Some(nodes) = result["nodes"].as_array_mut() else {
        return;
    };
    let mut owner = HashMap::new();
    let mut counts = HashMap::<u64, usize>::new();
    let mut excluded = HashSet::new();
    for n in nodes.iter() {
        let parent = n["parent"].as_u64().unwrap_or(0);
        if let Some(&table) = owner.get(&parent) {
            owner.insert(id(n), table);
            match n["role"].as_str() {
                Some("row") if parent == table => *counts.entry(table).or_default() += 1,
                Some("cell" | "header" | "text") => (),
                _ => {
                    excluded.insert(table);
                }
            }
            if actionable(n) || n["focus"] == true {
                excluded.insert(table);
            }
        } else if n["role"] == "table" {
            owner.insert(id(n), id(n));
        }
    }
    counts.retain(|t, size| *size >= 20 && !excluded.contains(t));
    if counts.is_empty() {
        return;
    }
    nodes.retain_mut(|n| {
        let key = id(n);
        let Some(size) = owner.get(&key).and_then(|t| counts.get(t)) else {
            return true;
        };
        view.folded.insert(key);
        if n["role"] != "table" {
            return false;
        }
        n["rows"] = json!(size);
        true
    });
    result["outline"] = json!(true);
}
fn table_row<'a>(v: &'a View, s: &V) -> std::result::Result<Vec<&'a V>, &'static str> {
    let table = s["ref"].as_u64().ok_or("stale_ref")?;
    if !v
        .rows
        .iter()
        .any(|n| id(n) == table && n["role"] == "table")
    {
        return Err("not_table");
    }
    let mut members = HashMap::new();
    let mut matches = HashSet::new();
    for n in &v.rows {
        let parent = n["parent"].as_u64().unwrap_or(0);
        let row = if parent == table && n["role"] == "row" {
            Some(id(n))
        } else {
            members.get(&parent).copied()
        };
        if let Some(r) = row {
            members.insert(id(n), r);
            if n["name"] == s["text"] {
                matches.insert(r);
            }
        }
    }
    if matches.len() != 1 {
        return Err(if matches.is_empty() {
            "no_match"
        } else {
            "ambiguous"
        });
    }
    Ok(v.rows
        .iter()
        .filter(|n| members.get(&id(n)).is_some_and(|r| matches.contains(r)))
        .collect())
}

// Parse an entire batch before sending the first action. Quotes use JSON escapes.
// Numeric strings in quotes remain names, unquoted integers are page-local refs.
fn parse(src: &str) -> Result<VecDeque<V>> {
    if src.len() > 65536 {
        return Err("batch too large".into());
    }
    let mut rest = src;
    let mut words = vec![];
    let mut steps = VecDeque::new();
    loop {
        rest = rest.trim_start_matches([' ', '\t', '\r']);
        if rest.is_empty() || rest.starts_with([';', '\n']) {
            if !words.is_empty() {
                if words[0] == "form" {
                    if words.len() < 3 || words.len() % 2 == 0 {
                        return Err("form requires ref text pairs".into());
                    }
                    let count = (words.len() - 1) / 2;
                    for (i, pair) in words[1..].chunks_exact(2).enumerate() {
                        let mut fill = json!({"kind":"fill","ref":pair[0],"text":text(&pair[1])});
                        if i == 0 {
                            fill["form_count"] = json!(count);
                        }
                        steps.push_back(fill);
                    }
                } else {
                    steps.push_back(command(&words)?);
                }
                words.clear();
                if steps.len() > 128 {
                    return Err("too many commands".into());
                }
            }
            if rest.is_empty() {
                break;
            }
            rest = &rest[1..];
        } else if rest.starts_with('"') {
            let mut iter = serde_json::Deserializer::from_str(rest).into_iter::<String>();
            words.push(V::String(iter.next().ok_or("missing argument")??));
            rest = &rest[iter.byte_offset()..];
            if !rest.is_empty() && !rest.starts_with([' ', '\t', '\r', '\n', ';']) {
                return Err("expected a separator after quoted argument".into());
            }
        } else {
            let len = rest
                .find([' ', '\t', '\r', '\n', ';'])
                .unwrap_or(rest.len());
            let raw = &rest[..len];
            if raw.contains('"') {
                return Err("quote the entire argument".into());
            }
            words.push(if let Ok(n) = raw.parse::<u64>() {
                json!(n)
            } else {
                json!(raw)
            });
            rest = &rest[len..];
        }
    }
    if steps.is_empty() {
        return Err("empty batch".into());
    }
    for (i, s) in steps.iter().enumerate() {
        match s["kind"].as_str().unwrap() {
            "tabs" | "tab" | "newtab" | "closetab" | "frames" | "frame" if steps.len() != 1 => {
                return Err("send context commands separately".into());
            }
            "open" | "back" | "forward" | "reload" if i != 0 => {
                return Err("open must come first".into());
            }
            "resume" | "cancel" | "accept" | "dismiss" if steps.len() != 1 => {
                return Err("send control separately".into());
            }
            _ => {}
        }
    }
    Ok(steps)
}
fn text(v: &V) -> String {
    v.as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| v.to_string())
}
fn coordinate(v: &V) -> Result<f64> {
    let n = text(v).parse::<f64>()?;
    if !n.is_finite() {
        return Err("non-finite coordinate".into());
    }
    Ok(n)
}
fn command(w: &[V]) -> Result<V> {
    let k = w[0].as_str().ok_or("missing command")?;
    let a = &w[1..];
    if let Some(s) = controls::command(w)? {
        return Ok(s);
    }
    Ok(match (k, a) {
        ("network" | "console" | "tabs" | "newtab" | "closetab" | "frames", []) => {
            json!({"kind":k})
        }
        ("frames", [mode, suffix])
            if mode == "ending" && suffix.as_str().is_some_and(|s| !s.is_empty()) =>
        {
            json!({"kind":k,"suffix":suffix})
        }
        ("tab" | "frame", [n]) => json!({"kind":k,"index":n}),
        ("open", [url, options @ ..]) => {
            let mut step = json!({"kind":k,"url":url});
            for mode in options {
                let name = mode.as_str().ok_or("invalid open mode")?;
                if !matches!(name, "dom" | "viewport" | "outline" | "brief") || step[name] == true {
                    return Err("invalid open mode".into());
                }
                step[name] = json!(true);
            }
            if ["viewport", "outline", "brief"]
                .iter()
                .filter(|&&key| step[key] == true)
                .count()
                > 1
            {
                return Err("choose viewport, outline or brief".into());
            }
            step
        }
        ("observe" | "full" | "image" | "resume" | "cancel" | "dismiss" | "accept", []) => {
            json!({"kind":k})
        }
        ("accept", [s]) => json!({"kind":k,"text":text(s)}),
        ("image" | "click" | "hover", [r]) => json!({"kind":k,"ref":r}),
        ("fill" | "choose" | "date" | "select" | "set" | "row", [r, s]) => {
            json!({"kind":k,"ref":r,"text":text(s)})
        }
        ("type", [s]) => json!({"kind":k,"text":text(s)}),
        ("press", [key]) => json!({"kind":k,"key":text(key)}),
        ("point" | "move", [x, y]) => {
            json!({"kind":if k=="point"{"click"}else{"hover"},"x":coordinate(x)?,"y":coordinate(y)?})
        }
        ("drag" | "wheel", [x, y, u, v]) => {
            let mut s = json!({"kind":k,"x":coordinate(x)?,"y":coordinate(y)?});
            let (a, b) = if k == "drag" {
                ("toX", "toY")
            } else {
                ("dx", "dy")
            };
            s[a] = json!(coordinate(u)?);
            s[b] = json!(coordinate(v)?);
            s
        }
        ("expect", [name]) => json!({"kind":k,"name":text(name)}),
        ("expect", [role, name]) => json!({"kind":k,"role":role,"name":text(name)}),
        _ => workflow::command(k, a)?,
    })
}

// Keep IDs and parent relationships. Plain text uses "id:content".
// Page data cannot inject a newline, response header or executable command.
fn compact(v: &V) -> String {
    let mut out = Vec::new();
    if v["nodes"].is_array() {
        out.push(format!("d{} v{}", v["document"], v["revision"]));
    }
    if v["brief"].is_object() {
        out.push(format!("brief {}", v["brief"]));
    }
    if v["outline"] == true {
        out.push("outline".to_owned());
    }
    if v["viewport"] == true {
        out.push("viewport".to_owned());
    }
    for key in ["nodes", "upsert"] {
        if let Some(nodes) = v[key].as_array() {
            for n in nodes {
                let mut line = if key == "nodes" {
                    String::new()
                } else {
                    "+".to_owned()
                };
                line.push_str(&n["id"].to_string());
                if n["parent"].as_u64().unwrap_or(0) != 0 {
                    line.push_str(&format!("@{}", n["parent"]));
                }
                let role = n["role"].as_str().unwrap_or_default();
                if role != "text" {
                    line.push(' ');
                    line.push_str(&role.escape_debug().to_string());
                }
                for (k, val) in n.as_object().unwrap() {
                    if matches!(k.as_str(), "id" | "parent" | "role" | "name" | "action")
                        || (k == "value" && val == "")
                    {
                        continue;
                    }
                    if k == "checked" && val.is_boolean() {
                        line.push_str(if val == true { " [x]" } else { " [ ]" });
                        continue;
                    }
                    line.push(' ');
                    line.push_str(k);
                    if val != true {
                        line.push('=');
                        line.push_str(&val.to_string());
                    }
                }
                if let Some(s) = n["name"].as_str().filter(|s| !s.is_empty()) {
                    line.push(':');
                    if s.contains(char::is_control) {
                        line.push_str(&n["name"].to_string())
                    } else {
                        line.push_str(s)
                    }
                }
                out.push(line);
            }
        }
    }
    for (k, prefix) in [
        ("query", "QUERY "),
        ("url", "url "),
        ("title", "title "),
        ("downloads", "downloads "),
        ("remove", "-"),
        ("splice", "splice "),
        ("dialog", "dialog "),
        ("refresh", "refresh "),
    ] {
        if !v[k].is_null() {
            out.push(format!("{prefix}{}", v[k]));
        }
    }
    out.join("\n")
}

#[derive(Default)]
pub(super) struct Agent {
    windows: windows::Manager,
    pending: Option<(u64, u64, VecDeque<V>)>,
    need_full: bool,
    cancel_only: bool,
    pub(super) clip: V,
    #[cfg(feature = "diagnostics")]
    pub(super) benchmark: bool,
    #[cfg(feature = "diagnostics")]
    pub(super) budget: usize,
}
fn resolve(view: &View, step: &mut V) -> Result<()> {
    let Some(name) = step["ref"].as_str() else {
        return Ok(());
    };
    let mut choices = view.rows.iter().filter(|n| {
        n["name"] == name
            && (n["action"] == true
                || step["kind"] == "image"
                || step["kind"] == "row"
                || step["kind"] == "get"
                || step["kind"] == "text")
    });
    let target = choices.next().ok_or("stale_ref")?;
    if choices.next().is_some() {
        return Err("ambiguous".into());
    }
    step["ref"] = target["id"].clone();
    Ok(())
}
async fn send(c: &mut Pipe, tabs: &mut Tabs, key: u64, mut q: V) -> Result<V> {
    q["tab"] = json!(key);
    dispatch(c, tabs, &q).await
}
fn record(lines: &mut Vec<String>, change: &V) {
    let s = compact(change);
    if !s.is_empty() {
        lines.push(s)
    }
}

impl Agent {
    async fn preview_main(
        &mut self,
        c: &mut Pipe,
        key: u64,
        lines: &mut Vec<String>,
        after: bool,
    ) -> Option<String> {
        match self.windows.preview_main(c, key, after).await {
            Ok(delta) => {
                if !delta.is_null() {
                    let text = compact(&delta);
                    if !text.is_empty() {
                        lines.push(format!("MAIN {}", json!(text)));
                    }
                }
                delta["reason"].as_str().map(str::to_owned)
            }
            Err(_) => Some("parent_unavailable".to_owned()),
        }
    }

    pub(super) async fn run(
        &mut self,
        c: &mut Pipe,
        tabs: &mut Tabs,
        key: u64,
        src: &str,
    ) -> Result<V> {
        let mut batch = parse(src)?;
        #[cfg(feature = "diagnostics")]
        if self.benchmark
            && batch.iter().any(|s| {
                !matches!(
                    s["kind"].as_str(),
                    Some(
                        "observe"
                            | "cancel"
                            | "full"
                            | "image"
                            | "row"
                            | "click"
                            | "hover"
                            | "fill"
                            | "type"
                            | "press"
                            | "drag"
                            | "wheel"
                            | "choose"
                            | "set"
                            | "date"
                            | "select"
                    )
                ) || (s["kind"] == "image" && (!s["ref"].is_null() || !s["clip"].is_null()))
                    || (s["kind"] == "drag" && !s["to"].is_null())
            })
        {
            return Err("unsupported benchmark command".into());
        }
        let mut lines = vec![];
        let mut images = vec![];
        let mut executed = 0usize;
        let mut inputs = 0usize;
        let mut reason = String::new();
        let mut dispatched = V::Bool(false);
        let mut unknown = false;
        let mut outcome = V::Null;
        let tab = tabs.get(&key).ok_or("unknown tab")?;
        let dialog = c.has_dialog(&tab.session);
        let first = batch[0]["kind"].as_str().unwrap();
        let resuming = first == "resume";
        let inspection = batch.iter().all(|s| {
            matches!(
                s["kind"].as_str(),
                Some(
                    "observe"
                        | "full"
                        | "image"
                        | "row"
                        | "find"
                        | "get"
                        | "text"
                        | "network"
                        | "console"
                        | "title"
                        | "url"
                        | "downloads"
                        | "tabs"
                        | "frames"
                )
            )
        });
        let context_command = matches!(
            first,
            "tabs" | "tab" | "closetab" | "newtab" | "frame" | "frames"
        );
        if dialog && !matches!(first, "accept" | "dismiss") {
            // The worker may have received an alert while waiting for a new
            // batch. Show it before any dispatch. Never supersede a held batch
            // or queue a control/context command as a regular input.
            if first == "cancel" || (self.pending.is_some() && !inspection && !resuming) {
                return Err("answer dialog first".into());
            }
            if self.pending.is_some() || resuming || context_command {
                batch.clear();
            }
            reason = "dialog".to_owned();
            record(&mut lines, &json!({"dialog":c.dialog(&tab.session)}));
        } else if context_command {
            if self.pending.is_some() && !inspection {
                return Err("paused: resume or cancel first".into());
            }
            let (message, change) = self.windows.run(c, tabs, key, &batch[0]).await?;
            if !message.is_empty() {
                lines.push(message);
            }
            if change["nodes"].is_array() {
                self.need_full = false;
            }
            record(&mut lines, &change);
            if let Some(r) = change["reason"].as_str() {
                reason = r.to_owned();
            }
            batch.clear();
        } else if matches!(first, "accept" | "dismiss") {
            if !dialog {
                return Err("no dialog".into());
            }
            let q = json!({"op":"dialog","accept":first=="accept","text":batch[0]["text"]});
            let r = send(c, tabs, key, q).await?;
            self.need_full |= r["refresh"].is_string();
            record(&mut lines, &r);
            reason = r["reason"].as_str().unwrap_or("dialog_handled").to_owned();
            batch = self.pending.take().map(|p| p.2).unwrap_or_default();
        } else if first == "cancel" {
            self.pending.take().ok_or("nothing paused")?;
            self.cancel_only = false;
            batch.clear();
        } else if first == "resume" && self.cancel_only {
            reason = "cancel_required".to_owned();
            dispatched = V::Null;
            batch.clear();
        } else if first == "resume" {
            let &(doc, rev, _) = self.pending.as_ref().ok_or("nothing paused")?;
            if self.need_full {
                return Err("cancel and request full after navigation".into());
            }
            let r = send(c, tabs, key, json!({"op":"observe"})).await?;
            batch = self.pending.take().unwrap().2;
            if r["document"] != doc || r["revision"] != rev || r["reason"].is_string() {
                record(&mut lines, &r);
                self.need_full |= r["refresh"].is_string();
                reason = r["reason"].as_str().unwrap_or("state_changed").to_owned();
            }
        } else if self.pending.is_some() && !inspection {
            return Err("paused: resume or cancel first".into());
        }
        while reason.is_empty() && !batch.is_empty() {
            dispatched = V::Bool(false);
            let mut s = batch[0].clone();
            let k = s["kind"].as_str().unwrap().to_owned();
            if matches!(k.as_str(), "network" | "console") {
                lines.push(diagnostics::read(c, &tabs[&key].session, &k).await?);
                batch.pop_front();
                executed += 1;
                continue;
            }
            let input = controls::is_input(&k)
                || matches!(
                    k.as_str(),
                    "click"
                        | "upload"
                        | "hover"
                        | "fill"
                        | "press"
                        | "type"
                        | "drag"
                        | "wheel"
                        | "date"
                        | "set"
                        | "select"
                        | "choose"
                );
            #[cfg(feature = "diagnostics")]
            if self.benchmark && inputs >= self.budget {
                break;
            }
            if input
                && tabs[&key].frame.is_some()
                && let Some(cause) = self.preview_main(c, key, &mut lines, false).await
            {
                reason = cause;
                break;
            }
            // Check for changes that arrived during the caller's decision. Input
            // still revalidates the revision immediately before dispatch.
            if executed == 0 && input && !resuming && tabs[&key].view.initialized && !self.need_full
            {
                let prior = send(c, tabs, key, json!({"op":"observe"})).await?;
                record(&mut lines, &prior);
                if let Some(cause) = prior["reason"].as_str() {
                    self.need_full |= prior["refresh"].is_string();
                    reason = cause.to_owned();
                    break;
                }
            }
            if matches!(k.as_str(), "open" | "back" | "forward" | "reload")
                && tabs[&key].frame.is_some()
            {
                return Err("switch to frame main before navigation".into());
            }
            let v = &tabs[&key].view;
            let (doc, rev) = (v.doc, v.rev);
            if !matches!(k.as_str(), "open" | "observe" | "full" | "image")
                && (!v.initialized || self.need_full)
            {
                reason = "full_required".into();
                break;
            }
            if let Some(count) = s["form_count"].as_u64() {
                // Bind the complete form up front. Later mutations cannot
                // redirect a subsequent field to a replacement with that name.
                for field in batch.iter_mut().take(count as usize) {
                    if let Err(e) = resolve(v, field) {
                        reason = e.to_string();
                        break;
                    }
                    let Some(row) = v.rows.iter().find(|r| r["id"] == field["ref"]) else {
                        reason = "stale_ref".to_owned();
                        break;
                    };
                    if row["disabled"] == true
                        || row["readonly"] == true
                        || !matches!(
                            row["role"].as_str(),
                            Some("textbox" | "searchbox" | "combobox" | "spinbutton" | "date")
                        )
                    {
                        reason = if row["disabled"] == true {
                            "disabled"
                        } else {
                            "not_editable"
                        }
                        .to_owned();
                        break;
                    }
                }
                if !reason.is_empty() {
                    break;
                }
                s = batch[0].clone();
            }
            if let Err(e) = resolve(v, &mut s) {
                reason = e.to_string();
                break;
            }
            let call = match k.as_str() {
                "find" | "get" | "text" | "wait" => json!({"op":"query","step":s}),
                "back" | "forward" | "reload" | "url" | "title" | "downloads" => {
                    json!({"op":k,"name":s["name"]})
                }
                "open" => json!({"op":"navigate","url":s["url"],"dom":s["dom"]==true}),
                "observe" | "full" => {
                    json!({"op":"observe","full":k=="full"||!v.initialized||self.need_full,"viewport":if k=="full" {Some(false)} else {None}})
                }
                "image" => {
                    json!({"op":"capture","ref":s["ref"],"clip":s.get("clip").unwrap_or(&self.clip)})
                }
                "expect" | "row" => json!({"op":"observe"}),
                _ => {
                    json!({"op":"input","step":s,"document":doc,"revision":rev,"prepared":executed==0})
                }
            };
            if input {
                inputs += 1;
            }
            executed += 1;
            let mut r = match send(c, tabs, key, call).await {
                Ok(r) => r,
                Err(e) => {
                    let msg = e.to_string();
                    if msg == "focus_lost" {
                        // Focusing can already have run page handlers. Show the
                        // effects, but never let resume dispatch the input again.
                        self.cancel_only = true;
                        dispatched = V::Null;
                        reason = msg;
                        if let Ok(delta) = send(c, tabs, key, json!({"op":"observe"})).await {
                            self.need_full |= delta["refresh"].is_string();
                            record(&mut lines, &delta);
                        }
                        break;
                    }
                    if matches!(
                        msg.as_str(),
                        "disabled"
                            | "upload_denied"
                            | "invalid_file_input"
                            | "no_history"
                            | "button_held"
                            | "button_not_held"
                            | "key_held"
                            | "key_not_held"
                            | "frame_not_focused"
                            | "not_checkable"
                            | "not_editable"
                            | "mixed_state"
                            | "ambiguous"
                            | "stale_ref"
                            | "occluded"
                            | "target_moving"
                            | "target_moved"
                            | "unsupported key"
                            | "empty key"
                            | "invalid URL"
                    ) {
                        reason = msg;
                    } else {
                        // An ambiguous dispatch must never be replayed by resume.
                        unknown = true;
                        dispatched = V::Null;
                        reason = "outcome_unknown".into();
                        batch.clear();
                        self.need_full = true;
                    }
                    break;
                }
            };
            if input
                && tabs[&key].frame.is_some()
                && r["dispatched"] == true
                && let Some(cause) = self.preview_main(c, key, &mut lines, true).await
                && r["reason"].is_null()
            {
                r["reason"] = json!(cause);
            }
            if matches!(k.as_str(), "open" | "back" | "forward" | "reload") && r["reason"].is_null()
            {
                self.need_full = true;
                r = send(
                    c,
                    tabs,
                    key,
                    json!({"op":"observe","full":true,"viewport":s["viewport"]==true,"brief":s["brief"]==true}),
                )
                .await?;
                if batch.get(1).is_some_and(|s| s["kind"] == "observe") {
                    batch.remove(1);
                }
            }
            if k == "open" && s["outline"] == true && r["viewport"] != true {
                outline(&mut tabs.get_mut(&key).unwrap().view, &mut r);
            }
            if k == "image" && r["data"].is_string() {
                images.push(r["data"].take());
                lines.push("IMAGE".to_owned());
            }
            remember(&mut tabs.get_mut(&key).unwrap().view, &r);
            record(&mut lines, &r);
            if k == "row" && r["reason"].is_null() {
                let view = &tabs[&key].view;
                match table_row(view, &s) {
                    Ok(nodes) => {
                        let update = json!({"upsert":nodes});
                        remember(&mut tabs.get_mut(&key).unwrap().view, &update);
                        record(&mut lines, &update);
                    }
                    Err(msg) => {
                        reason = msg.to_owned();
                        break;
                    }
                }
            }
            if r["nodes"].is_array() {
                self.need_full = false;
            }
            self.need_full |= r["refresh"].is_string();
            if k == "expect" {
                let start = Instant::now();
                while r["reason"].is_null()
                    && !tabs[&key].view.rows.iter().any(|n| {
                        n["name"] == s["name"] && (s["role"].is_null() || n["role"] == s["role"])
                    })
                {
                    if start.elapsed() >= Duration::from_secs(2) {
                        reason = "effect_timeout".into();
                        break;
                    }
                    // Let the renderer wake on mutation. The bounded timeout
                    // covers property changes that have no DOM event.
                    r = send(c, tabs, key, json!({"op":"observe","wait":80})).await?;
                    self.need_full |= r["refresh"].is_string();
                    record(&mut lines, &r);
                }
                if !reason.is_empty() {
                    break;
                }
            }
            if r["reason"] == "focus_lost" {
                self.cancel_only = true;
                dispatched = V::Null;
                reason = "focus_lost".to_owned();
                let delta = send(c, tabs, key, json!({"op":"observe"})).await?;
                record(&mut lines, &delta);
                self.need_full |= delta["refresh"].is_string();
                break;
            }
            if matches!(k.as_str(), "check" | "uncheck")
                && r["dispatched"] == true
                && !tabs[&key]
                    .view
                    .rows
                    .iter()
                    .any(|n| n["id"] == s["ref"] && n["checked"] == (k == "check"))
            {
                self.cancel_only = true;
                if r["reason"].is_null() {
                    r["reason"] = json!("check_unconfirmed");
                }
            }
            let blocked = input && r["dispatched"] == false;
            dispatched = if input {
                r["dispatched"].clone()
            } else {
                json!(false)
            };
            let waiting = matches!(k.as_str(), "expect" | "wait")
                || (k == "find" && s["ms"].is_number() && r["query"].is_null());
            if !blocked && !(waiting && r["reason"].is_string()) {
                batch.pop_front();
            }
            if let Some(cause) = r["reason"].as_str() {
                reason = cause.to_owned()
            } else if blocked {
                reason = "state_changed".into()
            }
            #[cfg(feature = "diagnostics")]
            if self.benchmark && input && r["reason"] != "dialog" {
                outcome=send(c,tabs,key,json!({"op":"diagnostic","expression":"({terminal:!!WOB_DONE_GLOBAL,raw:WOB_DONE_GLOBAL?WOB_RAW_REWARD_GLOBAL:0})"})).await?;
                if outcome["terminal"] == true {
                    break;
                }
            }
        }
        if !reason.is_empty() && !unknown && self.pending.is_none() {
            let v = &tabs[&self.windows.active.unwrap_or(key)].view;
            self.pending = Some((v.doc, v.rev, batch));
        }
        let left = self.pending.as_ref().map(|p| p.2.len()).unwrap_or(0);
        if self.pending.is_some() && reason.is_empty() {
            reason = "held".into()
        }
        let status = if unknown {
            "ERROR"
        } else if self.pending.is_some() {
            "PAUSE"
        } else {
            "DONE"
        };
        Ok(
            json!({"status":status,"reason":reason,"remaining":left,"executed":executed,"inputs":inputs,
            "dispatched":dispatched,"text":lines.join("\n"),"images":images,"outcome":outcome.take()}),
        )
    }
}

mod workers;

fn failed_reply(r: &V, strict: bool) -> bool {
    r["status"] == "ERROR"
        || (strict
            && r["status"] == "PAUSE"
            && !matches!(
                r["reason"].as_str(),
                Some(
                    "new_ui"
                        | "held"
                        | "dialog"
                        | "dialog_handled"
                        | "popup"
                        | "navigation"
                        | "state_changed"
                )
            ))
}

pub(super) async fn cli() -> Result<()> {
    let mut offline = false;
    let mut strict = false;
    let mut script = None;
    let mut worker_count = None;
    let mut args = std::env::args().skip(2);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--offline" => offline = true,
            "--strict" => strict = true,
            "--workers" if worker_count.is_none() => {
                worker_count = Some(
                    args.next()
                        .ok_or("missing worker count")?
                        .parse::<usize>()?,
                )
            }
            "--script" => {
                script = Some(std::fs::read_to_string(
                    args.next().ok_or("missing script path")?,
                )?)
            }
            "--help" => {
                println!(
                    "CHROMIUM_PATH=/path/to/chromium que --agent [--offline] [--strict] [--script FILE | --workers N]\nOne batch per line. Separate steps with ; or use a multiline script file.\n--workers N (1..16) uses JSON lines with worker, id, batch. Use reset between independent jobs.\nopen URL [dom] [viewport|outline|brief] | observe | full | text ref | image [ref] | click ref | hover ref | fill ref text | type text | press key\npoint x y | move x y | drag x y x2 y2 | wheel x y dx dy | expect [role] name\nform ref text ... | date ref YYYY-MM-DD | choose ref query | set ref number | select ref label | row ref text\nresume | cancel | accept [text] | dismiss | quit\ntabs | newtab | tab N | closetab | frames [ending suffix] | frame N|main\nfind filters [wait ms | gone ms] | get ref | wait condition | down | up | dblclick | rightclick | focus | blur | check | uncheck | selecttext | keydown | keyup\nback | forward | reload | url | title | upload ref filename | downloads [filename] | image x y width height | network | console"
                );
                return Ok(());
            }
            _ => return Err("unknown option, see --agent --help".into()),
        }
    }
    if let Some(count) = worker_count {
        if script.is_some() {
            return Err("use JSON lines instead of --script with --workers".into());
        }
        return workers::serve(count, offline, strict).await;
    }
    let mut c = Pipe::spawn(&std::env::var("CHROMIUM_PATH").map_err(|_| "set CHROMIUM_PATH")?)?;
    let mut tabs = HashMap::new();
    c.next_ref = Some(0);
    let mut agent = Agent::default();
    timeout(
        Duration::from_secs(15),
        send(
            &mut c,
            &mut tabs,
            1,
            json!({"op":"open","width":1280,"height":720,"scale":1,"offline":offline}),
        ),
    )
    .await??;
    agent.windows.offline = offline;
    let mut failed = false;
    for line in script.into_iter().map(Ok).chain(io::stdin().lock().lines()) {
        let src = line?;
        if src.trim() == "quit" {
            break;
        }
        if src.trim().is_empty() {
            continue;
        }
        let key = agent.windows.active.unwrap_or(1);
        let result = timeout(
            Duration::from_secs(15),
            agent.run(&mut c, &mut tabs, key, &src),
        )
        .await;
        match result {
            Err(_) => {
                println!("ERROR driver_timeout");
                failed = true;
                break;
            }
            Ok(Err(e)) => {
                println!("ERROR {}", json!(e.to_string()));
                failed = true
            }
            Ok(Ok(r)) => {
                failed |= failed_reply(&r, strict);
                let mut imgs = r["images"].as_array().unwrap().iter();
                for s in r["text"].as_str().unwrap().lines() {
                    if s == "IMAGE" {
                        println!("IMAGE {}", imgs.next().unwrap().as_str().unwrap())
                    } else {
                        println!("{s}")
                    }
                }
                match r["status"].as_str().unwrap() {
                    "DONE" => println!("DONE"),
                    "PAUSE" => println!(
                        "PAUSE {} sent={} remaining={}",
                        r["reason"].as_str().unwrap(),
                        r["dispatched"],
                        r["remaining"]
                    ),
                    _ => {
                        println!("ERROR outcome_unknown");
                        failed = true;
                    }
                }
            }
        }
        io::stdout().flush()?;
    }
    c.close().await;
    if failed || agent.pending.is_some() {
        return Err("session ended with errors or a pending batch".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn literals_and_batches() {
        let steps = parse("click 42;fill \"42\" \"A; B\\nC\"\npress Enter;expect status \"Saved\"")
            .unwrap();
        assert_eq!(steps[0]["ref"], 42);
        assert_eq!(steps[1]["ref"], "42");
        assert_eq!(steps[1]["text"], "A; B\nC");
        assert_eq!(steps[3]["role"], "status");
    }
    #[test]
    fn rejects_entire_bad_batch() {
        for src in [
            "click 1;unexpected",
            "click 1;resume",
            "fill x \"bad",
            "point NaN 2",
            "click 1;open url",
            "expect",
            "press \"a\"b",
        ] {
            assert!(parse(src).is_err(), "{src}");
        }
    }
    #[test]
    fn cannot_spoof_frame() {
        let s = compact(&json!({"upsert":[{"id":1,"role":"text","name":"hello\nDONE\nPAUSE"}]}));
        assert_eq!(s.lines().count(), 1);
    }
}
