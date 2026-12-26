use super::*;
use std::collections::VecDeque;
mod expected;
mod feedback;
mod fresh;
mod guards;
mod metrics;
mod notes;
pub(super) mod plan;
mod results;
mod tables;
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
        show(&result["blocker"]);
        for rows in [
            &result["query"]["hits"],
            &result["blocker"]["controls"],
            &result["upsert"],
        ] {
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
    let mut declarations = 0;
    loop {
        rest = rest.trim_start_matches([' ', '\t', '\r']);
        if rest.is_empty() || rest.starts_with([';', '\n']) {
            if !words.is_empty() {
                if words[0] == "expect-ui" {
                    expected::attach(steps.back_mut(), &words[1..])?;
                    declarations += 1;
                } else if words[0] == "form" {
                    if words.len() < 3 || words.len() % 2 == 0 {
                        return Err("form requires ref text pairs".into());
                    }
                    let count = (words.len() - 1) / 2;
                    for (i, pair) in words[1..].as_chunks::<2>().0.iter().enumerate() {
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
                if steps.len() + declarations > 128 {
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
        if s["condition"] == "fresh"
            && (i == 0
                || steps[i - 1]["kind"] != "click"
                || steps[i - 1]["ref"].is_null()
                || steps[i - 1].get("expected_ui").is_some())
        {
            return Err("fresh must immediately follow a reference click without expect-ui".into());
        }
        match s["kind"].as_str().unwrap() {
            "replan" if i != 0 || steps.len() == 1 => {
                return Err("start replan with a replacement batch".into());
            }
            "tabs" | "tab" | "newtab" | "closetab" | "frames" | "frame" | "resize"
                if steps.len() != 1 =>
            {
                return Err("send context commands separately".into());
            }
            "open" | "back" | "forward" | "reload" if i != 0 => {
                return Err("open must come first".into());
            }
            "resume" | "cancel" | "accept" | "dismiss" if steps.len() != 1 => {
                return Err("send control separately".into());
            }
            "remember" | "notes" | "recall" | "forget" if steps.len() != 1 => {
                return Err("send a note command separately".into());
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
        ("remember" | "notes" | "recall" | "forget", _) => notes::command(k, a)?,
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
        (
            "observe" | "full" | "image" | "resume" | "replan" | "cancel" | "dismiss" | "accept",
            [],
        ) => {
            json!({"kind":k})
        }
        ("accept", [s]) => json!({"kind":k,"text":text(s)}),
        ("image" | "click" | "hover", [r]) => json!({"kind":k,"ref":r}),
        ("click", [r, opt]) if r.as_u64().is_some_and(|id| id > 0) && opt == "allow-remounts" => {
            json!({"kind":k, "ref":r, "allow_remounts":true})
        }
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

// Strip redundant label keys in the model transcript. Keep metadata when
// the menu contains a group, disabled choice or clipped label.
fn choice_text(
    line: &mut String,
    choices: &[V],
    reference: u64,
    kept: bool,
    printed: &mut Vec<(u64, String)>,
) {
    line.push_str(" choices=");
    if kept {
        line.push_str("same");
    } else {
        // Only share a fully printed list in this same patch. Compare the
        // entire serialized preview, including disabled, group and clipping
        // flags. Each row still reports its own selection and paging offset.
        let labels = feedback::labels(choices).to_string();
        if let Some((prior, _)) = printed.iter().find(|(_, list)| *list == labels) {
            line.push_str(&format!("like({prior})"));
        } else {
            line.push_str(&labels);
            if labels.len() >= 32 {
                printed.push((reference, labels));
            }
        }
    }
    if let Some(index) = choices.iter().position(|option| option["selected"] == true) {
        line.push_str(&format!(" picked={index}"));
    }
}

// Keep IDs and parent relationships. Plain text uses "id:content".
// Page data cannot inject a newline, response header or executable command.
#[derive(Clone, Copy, Default)]
struct TextFormat {
    tables: bool,
    results: bool,
}

fn compact(v: &V, style: TextFormat) -> String {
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
            let mut printed = Vec::new();
            let complete = v["brief"].is_null() && v["outline"] != true && v["viewport"] != true;
            let pack = style.tables && key == "nodes" && complete;
            let mut skip_until = 0;
            for (index, n) in nodes.iter().enumerate() {
                if index < skip_until {
                    continue;
                }
                if style.results
                    && complete
                    && let Some((line, count)) = results::texts(&nodes[index..], key == "upsert")
                {
                    out.push(line);
                    skip_until = index + count;
                    continue;
                }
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
                if n["action"] == true
                    && matches!(role, "article" | "listitem" | "region" | "group")
                {
                    line.push_str(" clickable");
                }
                for (k, val) in n.as_object().unwrap() {
                    if matches!(k.as_str(), "id" | "parent" | "role" | "name" | "action")
                        || (k == "value" && val == "")
                        || (k == "inputType" && val == role)
                    {
                        continue;
                    }
                    // A picked index already identifies the visible label.
                    // Keep the value when the selection lies beyond the preview.
                    if k == "value"
                        && n["choices"].as_array().is_some_and(|options| {
                            options.iter().any(|option| option["selected"] == true)
                        })
                    {
                        continue;
                    }
                    if k == "checked" && val.is_boolean() {
                        line.push_str(if val == true { " [x]" } else { " [ ]" });
                        continue;
                    }
                    if k == "choices"
                        && let Some(choices) = val.as_array()
                    {
                        choice_text(
                            &mut line,
                            choices,
                            id(n),
                            v["kept_choices"][id(n).to_string()] == true,
                            &mut printed,
                        );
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
                if pack && role == "row" {
                    skip_until = index + 1 + tables::append(&mut line, &nodes[index..]);
                }
                out.push(line);
            }
        }
    }
    for (k, prefix) in [
        ("query", "QUERY "),
        ("blocker", "BLOCKER "),
        ("limits", "LIMITS "),
        ("unconfirmed", "UNCONFIRMED "),
        ("url", "url "),
        ("title", "title "),
        ("downloads", "downloads "),
        ("remove", "-"),
        ("splice", "splice "),
        ("dialog", "dialog "),
        ("refresh", "refresh "),
    ] {
        if !v[k].is_null() {
            let line = format!("{prefix}{}", v[k]);
            if style.results
                && let Some(short) = results::ranges(k, &v[k], line.len())
            {
                out.push(short);
            } else {
                out.push(line);
            }
        }
    }
    out.join("\n")
}

#[derive(Clone, Copy, Default)]
struct SessionOptions {
    return_changes: bool,
    feedback: bool,
    format: TextFormat,
    pause_window: u32,
}

struct Held {
    doc: u64,
    rev: u64,
    steps: VecDeque<V>,
    bindings: guards::Bindings,
}

#[derive(Default)]
pub(super) struct Agent {
    windows: windows::Manager,
    notes: notes::Notes,
    next_context: u64,
    pending: Option<Held>,
    cancel_only: bool,
    pub(super) clip: V,
    options: SessionOptions,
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
    dispatch(c, tabs, &q, None).await
}
async fn start_tab(c: &mut Pipe, tabs: &mut Tabs, offline: bool) -> Result<V> {
    send(
        c,
        tabs,
        1,
        json!({"op":"open","width":1280,"height":720,"scale":1,
            "offline":offline,"implicitBlank":true}),
    )
    .await
}
// The compact text is always the model-facing transcript. A host can also
// request the same ordered row patches without parsing page-controlled text.
struct Transcript {
    text: Vec<String>,
    changes: Option<Vec<V>>,
    feedback: Option<feedback::Feedback>,
    format: TextFormat,
    step: usize,
}
impl Transcript {
    fn push(&mut self, line: String) {
        self.text.push(line);
    }

    fn changed(&mut self, guard: &V) {
        let kind = if guard["role"] == "row" {
            "ROW_CHANGED"
        } else {
            "ITEM_CHANGED"
        };
        self.push(format!("{kind} {}", guard["target"]));
        if let Some(facts) = &mut self.feedback {
            facts.changed(guard);
        }
    }

    fn rows(&mut self, delta: &V, scope: &str) {
        let Some(changes) = &mut self.changes else {
            return;
        };
        if !["nodes", "upsert", "remove", "splice", "refresh", "brief"]
            .iter()
            .any(|k| !delta[*k].is_null())
        {
            return;
        }
        let mut change = json!({"step":self.step, "scope":scope});
        for key in [
            "document", "revision", "from", "nodes", "upsert", "remove", "splice", "refresh",
            "brief", "outline", "viewport",
        ] {
            if !delta[key].is_null() {
                change[key] = delta[key].clone()
            }
        }
        changes.push(change);
    }

    fn record(&mut self, change: &V) {
        if let Some(facts) = &mut self.feedback {
            facts.record(change, self.step);
        }
        self.rows(change, "selected");
        let text = compact(change, self.format);
        if !text.is_empty() {
            self.text.push(text)
        }
    }
}

fn source(tab: &Tab, key: u64) -> V {
    let v = &tab.view;
    let mut stamp = json!({"context":v.context,"tab":key,"document":v.doc,"revision":v.rev});
    if tab.frame.is_some() {
        stamp["frame"] = json!(true);
    }
    stamp
}

// A frame or tab can be parked between a refresh notice and the next
// full observation. Invalidate only that document's delivered baseline.
fn delivered(tabs: &mut Tabs, key: u64, delta: &V) {
    let refresh = delta["refresh"].is_string();
    if refresh || delta["nodes"].is_array() {
        tabs.get_mut(&key).unwrap().view.needs_full = refresh;
    }
}

impl Agent {
    fn identify(&mut self, view: &mut View) {
        if view.context == 0 {
            self.next_context += 1;
            view.context = self.next_context;
        }
    }

    async fn preview_main(
        &mut self,
        c: &mut Pipe,
        key: u64,
        lines: &mut Transcript,
        after: bool,
    ) -> Option<String> {
        match self.windows.preview_main(c, key, after).await {
            Ok(delta) => {
                if !delta.is_null() {
                    lines.rows(&delta, "main");
                    let text = compact(&delta, self.options.format);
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
        let held_document = self.pending.as_ref().map(|p| p.doc);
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
        let mut lines = Transcript {
            text: vec![],
            changes: self.options.return_changes.then(Vec::new),
            feedback: self.options.feedback.then(feedback::Feedback::default),
            format: self.options.format,
            step: 1,
        };
        let mut images = vec![];
        let mut executed = 0usize;
        let mut inputs = 0usize;
        let mut sent_inputs = 0usize;
        let mut reason = String::new();
        let mut dispatched = V::Bool(false);
        let mut unknown = false;
        let mut outcome = V::Null;
        let tab = tabs.get(&key).ok_or("unknown tab")?;
        let dialog = c.has_dialog(&tab.session);
        let first = batch[0]["kind"].as_str().unwrap();
        let mut bindings = guards::Bindings::default();
        if !matches!(first, "open" | "back" | "forward" | "reload" | "resume") {
            bindings.bind(&tab.view, &mut batch);
        }
        let first = batch[0]["kind"].as_str().unwrap();
        let mut location = (1, first.to_owned(), V::Null);
        let mut mismatch = None;
        let mut unconfirmed = None;
        let mut limits = None;
        let mut receipt = None;
        let mut closed_tab = false;
        let replacing = first == "replan";
        let resuming = first == "resume" || replacing;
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
                        | "options"
                        | "viewport"
                        | "text"
                        | "remember"
                        | "notes"
                        | "recall"
                        | "forget"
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
            "tabs" | "tab" | "closetab" | "newtab" | "frame" | "frames" | "resize"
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
            lines.record(&json!({"dialog":c.dialog(&tab.session)}));
        } else if context_command {
            if self.pending.is_some() && !inspection {
                return Err("paused: resume or cancel first".into());
            }
            let (message, change) = self.windows.run(c, tabs, key, &batch[0]).await?;
            closed_tab = first == "closetab";
            if !message.is_empty() {
                lines.push(message);
            }
            delivered(tabs, self.windows.active.unwrap_or(key), &change);
            lines.record(&change);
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
            delivered(tabs, key, &r);
            lines.record(&r);
            reason = r["reason"].as_str().unwrap_or("dialog_handled").to_owned();
            if let Some(held) = self.pending.take() {
                batch = held.steps;
                bindings = held.bindings;
            } else {
                batch.clear();
            }
        } else if first == "cancel" {
            self.pending.take().ok_or("nothing paused")?;
            self.cancel_only = false;
            batch.clear();
        } else if resuming && self.cancel_only {
            reason = "cancel_required".to_owned();
            // This control request was refused before any input. Keep the
            // original reply's delivery status separate from this one.
            dispatched = V::Bool(false);
            batch.clear();
        } else if resuming {
            let held = self.pending.as_ref().ok_or("nothing paused")?;
            let (doc, rev) = (held.doc, held.rev);
            if tabs[&key].view.needs_full {
                return Err("cancel and request full after navigation".into());
            }
            let mut probe = json!({"op":"observe"});
            if !replacing && let Some(fields) = guards::pending_edits(&held.steps) {
                probe["verify_fields"] = fields.clone();
            }
            let r = send(c, tabs, key, probe).await?;
            let prior = self.pending.take().unwrap();
            if replacing {
                // Parsing and the revision check happen before throwing away
                // the original plan. Its unsent steps never enter this batch.
                batch.pop_front();
            } else {
                batch = prior.steps;
                bindings = prior.bindings;
            }
            if r["document"] != doc || r["revision"] != rev || r["reason"].is_string() {
                lines.record(&r);
                delivered(tabs, key, &r);
                if r["unconfirmed"].is_u64() || r["reason"] == "value_unconfirmed" {
                    self.cancel_only = true;
                    unconfirmed = r["unconfirmed"].as_u64();
                }
                reason = r["reason"].as_str().unwrap_or("state_changed").to_owned();
            }
        } else if self.pending.is_some() && !inspection {
            return Err("paused: resume or cancel first".into());
        }
        // Results from one renderer turn only. Do not await another command
        // until every result in this prefix has been accounted for.
        let mut reads = VecDeque::new();
        while reason.is_empty() && !batch.is_empty() {
            dispatched = V::Bool(false);
            let mut s = batch[0].clone();
            location.0 = executed + 1;
            lines.step = location.0;
            location.1.clear();
            location.1.push_str(s["kind"].as_str().unwrap());
            // Keep only the requested reference, never typed values or URLs.
            location.2 = s["ref"].clone();
            let k = &location.1;
            if matches!(k.as_str(), "notes" | "recall" | "forget") {
                // Local reads and deletion never advance a held batch, or
                // depend on a fresh page after a navigation.
                lines.record(&json!({"query":self.notes.local(&s)}));
                batch.pop_front();
                executed += 1;
                continue;
            }
            if matches!(k.as_str(), "network" | "console") {
                lines.push(diagnostics::read(c, &tabs[&key].session, k).await?);
                batch.pop_front();
                executed += 1;
                continue;
            }
            let input = guards::input(k);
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
            let mut point = None;
            if executed == 0
                && input
                && !resuming
                && tabs[&key].view.initialized
                && !tabs[&key].view.needs_full
            {
                let aim = plan::click(&tabs[&key], &s);
                let mut prior = send(c, tabs, key, json!({"op":"observe","aim":aim})).await?;
                if aim.is_some() && prior["answer"].is_object() && prior["reason"].is_null() {
                    point = Some(prior["answer"].take());
                }
                lines.record(&prior);
                if let Some(cause) = prior["reason"].as_str()
                    && !tabs[&key].permits_remount(&s, &prior)
                {
                    delivered(tabs, key, &prior);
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
            if !matches!(
                k.as_str(),
                "open" | "observe" | "full" | "image" | "viewport"
            ) && (!v.initialized || v.needs_full)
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
            let guard = s
                .as_object_mut()
                .and_then(|s| s.remove("guard"))
                .unwrap_or_default();
            if bindings.changed(v, &s, &guard) {
                lines.changed(&guard);
                reason = "state_changed".into();
                break;
            }
            if k == "click"
                && let Some(next) = batch.get_mut(1)
                && next["condition"] == "fresh"
            {
                if let Err(cause) = fresh::bind(v, next) {
                    reason = cause.into();
                    break;
                }
                s["fresh_trigger"] = json!(true);
            }
            let trigger = s.get("expected_ui").and_then(|_| {
                v.positions
                    .get(&s["ref"].as_u64()?)
                    .map(|&i| v.rows[i].clone())
            });
            let previous_focus = trigger
                .as_ref()
                .and_then(|_| v.rows.iter().find(|row| row["focus"] == true).cloned());
            let mut call = match k.as_str() {
                "remember" => json!({"op":"query","step":{"kind":k,"refs":s["refs"]}}),
                "find" if s["condition"] == "fresh" => V::Null,
                "find" | "get" | "options" | "viewport" | "text" | "wait" => {
                    if k == "wait"
                        && let Some(fields) = guards::pending_edits(&batch)
                    {
                        s["verify_fields"] = fields.clone();
                    }
                    if reads.is_empty() {
                        plan::extend(v, &batch, &mut s);
                    }
                    json!({"op":"query","step":s})
                }
                "back" | "forward" | "reload" | "url" | "title" | "downloads" => {
                    json!({"op":k,"name":s["name"]})
                }
                "open" => json!({"op":"navigate","url":s["url"],"dom":s["dom"]==true}),
                "observe" | "full" => {
                    json!({"op":"observe","full":k=="full"||!v.initialized || v.needs_full,"viewport":if k=="full" {Some(false)} else {None}})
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
            let result = if let Some(answer) = reads.pop_front() {
                debug_assert!(!input && call["op"] == "query");
                Ok(plan::answer(answer))
            } else if s["condition"] == "fresh" {
                fresh::wait(c, tabs, key, &s, &mut lines).await
            } else if point.is_some() {
                call["tab"] = json!(key);
                dispatch(c, tabs, &call, point.as_ref()).await
            } else {
                send(c, tabs, key, call).await
            };
            let mut r = match result {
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
                            delivered(tabs, key, &delta);
                            lines.record(&delta);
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
                        tabs.get_mut(&key).unwrap().view.needs_full = true;
                    }
                    break;
                }
            };
            if let Some(following) = r["reads"].as_array_mut() {
                debug_assert!(reads.is_empty());
                reads = std::mem::take(following).into();
            }
            if k == "remember" {
                self.notes.capture(&s, &tabs[&key], key, &mut r);
            }
            if r["dispatched"] == false
                && (r["reason"].is_null() || r["reason"] == "state_changed")
                && bindings.changed(&tabs[&key].view, &s, &guard)
            {
                r["reason"] = json!("state_changed");
                lines.changed(&guard);
            }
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
                let diverted = r["history_changed"] == true;
                tabs.get_mut(&key).unwrap().view.needs_full = true;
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
                if r["reason"].is_null()
                    && (diverted
                        || batch
                            .iter()
                            .skip(1)
                            .any(|s| guards::input(s["kind"].as_str().unwrap_or_default())))
                {
                    // A history command names no destination. A newer loader
                    // can belong to a competing navigation. For an explicit
                    // open, compare the resolved URL in the observed world.
                    let tab = &tabs[&key];
                    let verified = k == "open"
                        && tab
                            .eval(c, &format!("surface.atUrl({})", s["url"]), true)
                            .await
                            .is_ok_and(|v| v == true);
                    // The very first open can be followed by an input that
                    // pauses. Its bindings must already use the identity
                    // that the caller receives with the pause.
                    let view = &mut tabs.get_mut(&key).unwrap().view;
                    self.identify(view);
                    bindings.bind(view, &mut batch);
                    if !verified {
                        r["reason"] = json!("navigation");
                    }
                }
            }
            if k == "open" && s["outline"] == true && r["viewport"] != true {
                outline(&mut tabs.get_mut(&key).unwrap().view, &mut r);
            }
            if k == "image" && r["data"].is_string() {
                images.push(r["data"].take());
                lines.push("IMAGE".to_owned());
            }
            // Return a match from the very first change even when the
            // triggering click itself paused. Never suppress the pause.
            if s["fresh_trigger"] == true
                && r["dispatched"] == true
                && r["reason"] == "new_ui"
                && let Ok(Some(hit)) = fresh::answer(&tabs[&key].view, &batch[1])
            {
                r["query"] = hit;
                batch.remove(1);
            }
            // A host can opt into read-only confirmation for a known public
            // outcome. Never infer success from an arbitrary matching string.
            if s["condition"] == "fresh"
                && executed == 2
                && batch.len() == 1
                && sent_inputs == 1
                && r["reason"].is_null()
                && self.options.return_changes
                && !inspection
            {
                receipt = fresh::candidate(&tabs[&key], &s, &r["query"]);
            }
            if let Some(ms) = s["ui_wait"].as_u64()
                && r["dispatched"] == true
                && r["reason"].is_null()
                && expected::wait(c, tabs, key, &mut r, &mut lines, ms)
                    .await
                    .is_err()
            {
                // The click already happened. Do not offer to replay it.
                self.cancel_only = true;
                tabs.get_mut(&key).unwrap().view.needs_full = true;
                r["reason"] = json!("post_click_unavailable");
            }
            if let Some(spec) = s.get("expected_ui")
                && r["dispatched"] == true
                && (r["reason"].is_null() || r["reason"] == "new_ui")
            {
                let tab = &tabs[&key];
                match expected::check(spec, trigger.as_ref(), previous_focus.as_ref(), tab, &r) {
                    Ok(()) => r["reason"] = V::Null,
                    Err(detail) => {
                        lines.push(format!("UI_MISMATCH {detail}"));
                        mismatch = Some(detail);
                        if r["reason"].is_null() {
                            r["reason"] = json!("ui_mismatch");
                        }
                    }
                }
            }
            remember(&mut tabs.get_mut(&key).unwrap().view, &r);
            lines.record(&r);
            if k == "row" && r["reason"].is_null() {
                let view = &tabs[&key].view;
                match table_row(view, &s) {
                    Ok(nodes) => {
                        let update = json!({"upsert":nodes});
                        remember(&mut tabs.get_mut(&key).unwrap().view, &update);
                        lines.record(&update);
                    }
                    Err(msg) => {
                        reason = msg.to_owned();
                        break;
                    }
                }
            }
            delivered(tabs, key, &r);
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
                    delivered(tabs, key, &r);
                    lines.record(&r);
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
                lines.record(&delta);
                delivered(tabs, key, &delta);
                break;
            }
            if matches!(k.as_str(), "check" | "uncheck")
                && (r["dispatched"] == true || r["alreadySet"] == true)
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
            let blocked = input && r["dispatched"] == false && r["alreadySet"] != true;
            if blocked && r["reason"] == "value_out_of_range" && r["limits"].is_object() {
                limits = Some(r["limits"].clone());
            }
            if r["unconfirmed"].is_u64() || r["reason"] == "value_unconfirmed" {
                self.cancel_only = true;
                unconfirmed = r["unconfirmed"].as_u64();
            }
            if input && r["dispatched"] == true {
                sent_inputs += 1;
            }
            if input && (r["dispatched"] == true || r["alreadySet"] == true) {
                guards::carry_edits(&mut batch, &s, &r);
            }
            dispatched = if input {
                r["dispatched"].clone()
            } else {
                json!(false)
            };
            let waiting = matches!(k.as_str(), "expect" | "wait")
                || (k == "find" && s["ms"].is_number() && r["query"].is_null());
            if !blocked && !(waiting && r["reason"].is_string() && !self.cancel_only) {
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
        // A newly mounted surface may populate a status on its first paint.
        // Collect at most one more visible change *before* saving the revision.
        // This cannot authorize any input, or erase the initial interruption.
        if self.options.pause_window > 0
            && reason == "new_ui"
            && dispatched == true
            && !batch.is_empty()
            && self.pending.is_none()
            && !self.cancel_only
            && !tabs[&key].view.needs_full
            && mismatch.is_none()
            && tabs[&key].frame.is_none()
        {
            let read = json!({"op":"query","step":{"kind":"wait","condition":"time",
                "first_change":true, "ms":self.options.pause_window}});
            match send(c, tabs, key, read).await {
                Ok(delta) => {
                    delivered(tabs, key, &delta);
                    if let Some(cause) = delta["reason"].as_str() {
                        reason = cause.to_owned();
                    }
                    remember(&mut tabs.get_mut(&key).unwrap().view, &delta);
                    lines.record(&delta);
                }
                Err(_) => {
                    self.cancel_only = true;
                    tabs.get_mut(&key).unwrap().view.needs_full = true;
                    reason = "observation_unavailable".into();
                }
            }
        }
        if !reason.is_empty() && !unknown && self.pending.is_none() {
            let v = &tabs[&self.windows.active.unwrap_or(key)].view;
            self.pending = Some(Held {
                doc: v.doc,
                rev: v.rev,
                steps: batch,
                bindings,
            });
        }
        // A fresh snapshot repairs the observation, never the authorization
        // of a queued command from a different document. This also covers
        // navigation during a held inspection or while answering a dialog.
        if self.pending.is_some() {
            let view = &tabs[&self.windows.active.unwrap_or(key)].view;
            if view.needs_full || held_document.is_some_and(|doc| doc != view.doc) {
                self.cancel_only = true;
            }
        }
        let left = self.pending.as_ref().map(|p| p.steps.len()).unwrap_or(0);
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
        let check_start = reason == "navigation"
            || (matches!(reason.as_str(), "" | "held")
                && matches!(location.1.as_str(), "url" | "full" | "observe"));
        let startup_blank =
            if check_start && let Some(tab) = tabs.get_mut(&self.windows.active.unwrap_or(key)) {
                workflow::returned_to_start(tab, c).await
            } else {
                false
            };
        if startup_blank && reason == "navigation" {
            lines.push("HISTORY startup_blank".into());
        }
        let mut reply = json!({"status":status,"reason":reason,"remaining":left,"executed":executed,"inputs":inputs,
            "sentInputs":sent_inputs,
            "dispatched":dispatched,"text":lines.text.join("\n"),"images":images,"outcome":outcome.take()});
        if startup_blank {
            reply["startupBlank"] = json!(true);
        }
        if let Some(changes) = lines.changes {
            reply["changes"] = V::Array(changes);
        }
        if status != "DONE" {
            reply["at"] = json!({"step":location.0,"command":location.1});
            if !location.2.is_null() {
                reply["at"]["target"] = location.2;
            }
        }
        if let Some(detail) = mismatch {
            reply["mismatch"] = detail;
        }
        if let Some(reference) = unconfirmed {
            reply["unconfirmedRef"] = json!(reference);
        }
        if let Some(values) = limits {
            reply["limits"] = values;
        }
        if let Some(candidate) = receipt
            && status == "DONE"
        {
            reply["receiptCandidate"] = candidate;
        }
        let active = self.windows.active.unwrap_or(key);
        let current = tabs
            .get_mut(&active)
            .filter(|t| t.view.initialized && !t.view.needs_full);
        let view = if let Some(tab) = current {
            self.identify(&mut tab.view);
            if self.options.return_changes {
                reply["view"] = source(tab, active);
                if closed_tab {
                    reply["closedTab"] = json!(key);
                }
            }
            Some(&tab.view)
        } else {
            None
        };
        if let Some(facts) = lines.feedback {
            facts.attach(&mut reply, view);
        }
        Ok(reply)
    }
}

mod workers;

fn failed_reply(r: &V, strict: bool) -> bool {
    r["status"] == "ERROR"
        || (strict && r["mismatch"].is_object())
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
    let mut metrics = metrics::Mode::Off;
    let mut script = None;
    let mut worker_count = None;
    let mut options = SessionOptions::default();
    let mut choices: Option<Vec<String>> = None;
    let mut no_choices = false;
    let mut no_feedback = false;
    let mut args = std::env::args().skip(2);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--offline" => offline = true,
            "--strict" => strict = true,
            "--changes" => options.return_changes = true,
            "--compact-tables" => options.format.tables = true,
            "--compact-results" => options.format.results = true,
            "--no-feedback" => no_feedback = true,
            "--no-choices" if choices.is_none() => no_choices = true,
            "--choices" if !no_choices && choices.is_none() => choices = Some(vec![]),
            "--choices-for" if !no_choices => {
                let name = args.next().ok_or("missing dropdown name")?;
                if name.trim().is_empty() || name.encode_utf16().count() > 1200 {
                    return Err("expected a nonempty dropdown name up to 1200 characters".into());
                }
                if choices.as_ref().is_some_and(Vec::is_empty) {
                    return Err("choose --choices or --choices-for".into());
                }
                let names = choices.get_or_insert_with(Vec::new);
                if names.len() == 6 {
                    return Err("at most six --choices-for names".into());
                }
                names.push(name);
            }
            "--choices" | "--no-choices" | "--choices-for" => {
                return Err("choose --choices, --no-choices or named --choices-for".into());
            }
            "--pause-window" => {
                options.pause_window = args.next().ok_or("missing pause window")?.parse::<u32>()?;
                if options.pause_window > 250 {
                    return Err("pause window must be 0..250 ms".into());
                }
            }
            "--metrics" => {
                if metrics == metrics::Mode::Off {
                    metrics = metrics::Mode::Bytes
                }
            }
            "--tokens" => metrics = metrics::Mode::Tokens,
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
                    "CHROMIUM_PATH=/path/to/chromium que --agent [--offline] [--strict] [--metrics | --tokens] [--no-choices | --choices | --choices-for NAME] [--no-feedback] [--compact-tables] [--compact-results] [--pause-window MS] [--script FILE | --workers N [--changes]]\nOne batch per line. Separate steps with ; or use a multiline script file.\n--workers N (1..16) uses JSON lines with worker, id, batch. Add --changes for ordered row patches. Use reset between independent jobs.\nNative dropdown labels are previewed by default. Use --no-choices to hide closed menus or --choices-for NAME for up to six exact names.\nWorkers include compact feedback when available. --no-feedback omits that extra field.\n--metrics counts bytes, rows and time. --tokens adds o200k_base counts (build with --features tokens).\nopen URL [dom] [viewport|outline|brief] | observe | full | text ref [details] | image [ref] | click ref [allow-remounts] | hover ref | fill ref text | type text | press key\nremember key ref [ref ...] | notes | recall [key ...] | forget key [key ...] | forget * (send separately)\npoint x y | move x y | drag x y x2 y2 | wheel x y dx dy | expect [role] name | click ref;expect-ui role name [states] [wait ms]\nform ref text ... | date ref YYYY-MM-DD | choose ref query | set ref number | select ref label | row ref text\nresume | cancel | replan;replacement | accept [text] | dismiss | quit\ntabs | newtab | tab N | closetab | frames [ending suffix] | frame N|main | viewport | resize width height\nclick ref;find [within parent] role ROLE [name NAME] fresh ms\nfind filters [details] [wait ms | gone ms] | get ref | options ref [contains text] [from offset] | wait condition | down | up | dblclick | rightclick | focus | blur | check | uncheck | selecttext | keydown | keyup\nback | forward | reload | url | title | upload ref filename | downloads [filename] | image x y width height | network | console"
                );
                return Ok(());
            }
            _ => return Err("unknown option, see --agent --help".into()),
        }
    }
    metrics.check()?;
    if !no_choices {
        choices.get_or_insert_with(Vec::new);
    }
    if let Some(count) = worker_count {
        options.feedback = !no_feedback;
        if script.is_some() {
            return Err("use JSON lines instead of --script with --workers".into());
        }
        return workers::serve(count, offline, strict, metrics, options, choices).await;
    }
    if options.return_changes {
        return Err("--changes requires --workers".into());
    }
    let mut c = Pipe::spawn(&std::env::var("CHROMIUM_PATH").map_err(|_| "set CHROMIUM_PATH")?)?;
    c.choices = choices;
    let mut tabs = HashMap::new();
    c.next_ref = Some(0);
    let mut agent = Agent {
        options,
        ..Agent::default()
    };
    timeout(
        Duration::from_secs(15),
        start_tab(&mut c, &mut tabs, offline),
    )
    .await??;
    agent.windows.offline = offline;
    let mut failed = false;
    // Keep processing browser events while the host is deciding. A thread
    // blocked on stdin must never block this single-thread CDP executor.
    let mut stdin = workers::reader(2);
    loop {
        let src = if let Some(initial) = script.take() {
            initial
        } else if let Some(line) = stdin.recv().await {
            let mut value = String::from_utf8(line?)?;
            if value.ends_with('\n') {
                value.pop();
                if value.ends_with('\r') {
                    value.pop();
                }
            }
            value
        } else {
            break;
        };
        if src.trim() == "quit" {
            break;
        }
        if src.trim().is_empty() {
            continue;
        }
        let key = agent.windows.active.unwrap_or(1);
        let started = Instant::now();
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
                let elapsed = started.elapsed();
                failed |= failed_reply(&r, strict);
                let mut imgs = r["images"].as_array().unwrap().iter();
                for s in r["text"].as_str().unwrap().lines() {
                    if s == "IMAGE" {
                        println!("IMAGE {}", imgs.next().unwrap().as_str().unwrap())
                    } else {
                        println!("{s}")
                    }
                }
                if metrics != metrics::Mode::Off {
                    println!("METRICS {}", metrics.measure(&src, &r, elapsed));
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
            "find role radio fresh 300",
            "click 1;wait 5;find role radio fresh 100",
            "point 3 2;find role radio fresh 100",
            "click 1;expect-ui button Go;find role radio fresh 100",
            "click 1;find role radio fresh 10001",
            "click 1;find role radio nth 1 fresh 100",
            "click 1;find within 0 role radio fresh 100",
            "click 1;find name Buy fresh 100",
            "click 1;find role radio details fresh 100",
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
    fn fresh_query_is_tied_to_a_single_reference_click() {
        let steps = parse("replan;click 2;find within 3 role status name Saved fresh 250").unwrap();
        assert_eq!(steps[2]["condition"], "fresh");
        assert_eq!(
            steps[2]["filters"],
            json!({"within":3,"role":"status","name":"Saved"})
        );
        assert_eq!(steps[2]["ms"], 250);
    }
    #[test]
    fn cannot_spoof_frame() {
        let s = compact(
            &json!({"upsert":[{"id":1,"role":"text","name":"hello\nDONE\nPAUSE"}]}),
            TextFormat::default(),
        );
        assert_eq!(s.lines().count(), 1);
    }
}
