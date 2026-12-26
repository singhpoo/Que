// Extra agent controls. Read-only operations use the same incremental index and
// the same action-interruption rules as the ordinary observation path.
use super::*;

#[derive(Default)]
pub(super) struct State {
    held: Vec<String>,
    button: Option<String>,
}

fn text(v: &V) -> String {
    v.as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| v.to_string())
}

fn millis(arg: Option<&V>) -> Result<u64> {
    let Some(ms) = arg else { return Ok(2000) };
    Ok(ms
        .as_u64()
        .filter(|&n| n <= 10_000)
        .ok_or("expected 0..10000 ms")?)
}

pub(super) fn is_input(kind: &str) -> bool {
    matches!(
        kind,
        "down"
            | "up"
            | "keydown"
            | "keyup"
            | "dblclick"
            | "rightclick"
            | "focus"
            | "blur"
            | "check"
            | "uncheck"
            | "selecttext"
    )
}

pub(super) fn resize(w: &V, h: &V) -> Result<V> {
    let dimension = |v: &V| {
        v.as_u64()
            .filter(|n| (1..=4096).contains(n))
            .ok_or("viewport dimensions must be integers in 1..4096")
    };
    Ok(json!({"kind":"resize","width":dimension(w)?,"height":dimension(h)?,"scale":1}))
}

pub(super) fn command(w: &[V]) -> Result<Option<V>> {
    let k = w[0].as_str().ok_or("missing command")?;
    let a = &w[1..];
    Ok(Some(match (k, a) {
        (
            "get" | "text" | "dblclick" | "rightclick" | "focus" | "blur" | "check" | "uncheck"
            | "selecttext",
            [r],
        ) => json!({"kind":k,"ref":r}),
        ("text", [r, details]) if details == "details" => {
            json!({"kind":k,"ref":r,"details":true})
        }
        ("drag", [src, dst]) => json!({"kind":k,"ref":src,"to":dst}),
        ("viewport", []) => json!({"kind":k}),
        ("resize", [w, h]) => resize(w, h)?,
        ("options", [target, args @ ..]) => {
            let (filters, from) = match args {
                [filters @ .., mode, index] if mode == "from" => (
                    filters,
                    index
                        .as_u64()
                        .filter(|&n| n <= u32::MAX as u64)
                        .ok_or("invalid option offset")?,
                ),
                _ => (args, 0),
            };
            let contains = match filters {
                [] => String::new(),
                [mode, value] if mode == "contains" => text(value),
                _ => return Err("use options ref [contains text] [from offset]".into()),
            };
            json!({"kind":k,"ref":target,"contains":contains,"from":from})
        }
        ("down" | "up", [x, y] | [x, y, _]) => {
            let parse = |v: &V| {
                text(v)
                    .parse::<f64>()
                    .ok()
                    .filter(|n| n.is_finite())
                    .ok_or("invalid coordinate")
            };
            let button = a.get(2).map(text).unwrap_or_else(|| "left".into());
            if !matches!(button.as_str(), "left" | "middle" | "right") {
                return Err("invalid button".into());
            }
            json!({"kind":k,"x":parse(x)?,"y":parse(y)?,"button":button})
        }
        ("keydown" | "keyup" | "press", [v]) => {
            let value = text(v);
            let parts = chord(&value)?;
            if k != "press" && parts.len() > 1 {
                return Err("hold one key at a time".into());
            }
            json!({"kind":k,"key":value})
        }
        ("find", args) => {
            let (args, condition, ms) = match args {
                [filters @ .., mode, time]
                    if (mode == "wait" || mode == "gone" || mode == "fresh")
                        && (filters.len() % 2 == 0
                            || filters.last().is_some_and(|s| s == "details")) =>
                {
                    if filters.is_empty() {
                        return Err("find needs a filter before its wait".into());
                    }
                    (filters, mode.clone(), json!(millis(Some(time))?))
                }
                _ => (args, V::Null, V::Null),
            };
            let (args, details) = match args {
                [args @ .., flag] if flag == "details" && args.len() % 2 == 0 => (args, true),
                _ => (args, false),
            };
            if args.is_empty() || args.len() % 2 != 0 {
                return Err("find needs filter/value pairs".into());
            }
            let mut f = json!({});
            for pair in args.as_chunks::<2>().0 {
                let name = pair[0].as_str().ok_or("invalid filter")?;
                if !f[name].is_null() {
                    return Err("duplicate filter".into());
                }
                f[name] = match name {
                    "name" | "iname" | "role" | "contains" | "label" | "alt" | "title" | "text"
                    | "testid" | "placeholder" => json!(text(&pair[1])),
                    "nth" | "within" if pair[1].is_u64() => pair[1].clone(),
                    "enabled" if pair[1] == "true" || pair[1] == "false" => {
                        json!(pair[1] == "true")
                    }
                    _ => return Err("unknown filter or invalid value".into()),
                }
            }
            if condition == "gone" && f["nth"].is_number() {
                return Err("gone checks all matches, omit nth".into());
            }
            if condition == "fresh"
                && (details
                    || !f["role"].as_str().is_some_and(|r| !r.trim().is_empty())
                    || f["within"] == 0
                    || f.as_object()
                        .unwrap()
                        .keys()
                        .any(|k| !matches!(k.as_str(), "role" | "name" | "within")))
            {
                return Err("fresh needs role, optional name and optional within".into());
            }
            if details {
                f["details"] = json!(true);
            }
            json!({"kind":k, "filters":f,"condition":condition,"ms":ms})
        }
        ("wait", [t]) if t.is_u64() => json!({"kind":k,"condition":"time","ms":millis(Some(t))?}),
        ("wait", [cond] | [cond, _]) if cond == "load" => {
            json!({"kind":k,"condition":cond,"ms":millis(a.get(1))?})
        }
        ("wait", [cond, t] | [cond, t, _]) => {
            if !matches!(
                cond.as_str(),
                Some(
                    "visible"
                        | "hidden"
                        | "enabled"
                        | "disabled"
                        | "editable"
                        | "focused"
                        | "checked"
                        | "unchecked"
                        | "url"
                )
            ) {
                return Err("unknown wait condition".into());
            }
            let target = if cond == "url" {
                json!(text(t))
            } else {
                t.clone()
            };
            json!({"kind":k,"condition":cond,"target":target,"ms":millis(a.get(2))?})
        }
        _ => return Ok(None),
    }))
}

// A wait that succeeds against the current index never needs a copy.
// Keep the starting view only when a patch may need to be merged with a
// subsequent observation, before that first patch mutates any rows.
pub(super) struct Probe<'a> {
    pub step: &'a V,
    initial: Option<View>,
}
impl<'a> Probe<'a> {
    pub fn new(step: &'a V) -> Self {
        Self {
            step,
            initial: None,
        }
    }

    pub fn checkpoint(&mut self, view: &View, packet: &V) {
        if self.initial.is_none()
            && self.step["ms"].is_number()
            && !packet["patch"].is_null()
            && self.step["first_change"] != true
        {
            self.initial = Some(view.clone());
        }
    }
}

pub(super) async fn query(tab: &mut Tab, c: &mut Pipe, s: &V) -> Result<V> {
    let timed_find = s["kind"] == "find" && s["ms"].is_number();
    let wait = s["kind"] == "wait" || timed_find;
    let start = Instant::now();
    let limit = Duration::from_millis(s["ms"].as_u64().unwrap_or(0).min(10_000));
    let mut probe = Probe::new(s);
    let mut out;
    loop {
        // One renderer call can wait through quiet periods. Every nonempty
        // patch returns to Rust immediately for the usual new-UI checks.
        let ms = limit
            .saturating_sub(start.elapsed())
            .as_micros()
            .div_ceil(1000) as u32;
        out = tab
            .observe_scope(c, ReadMode::Changes, ms, None, Some(&mut probe))
            .await?;
        let answer = if let Some(value) = out.as_object_mut().and_then(|map| map.remove("answer")) {
            value
        } else if out["reason"].is_null() && s["condition"] != "time" {
            tab.eval(c, &format!("surface.query({s})"), true).await?
        } else {
            V::Null
        };
        if answer["error"].is_string() {
            if out["reason"].is_null() {
                out["reason"] = answer["error"].clone();
            }
            break;
        }
        if !answer.is_null() {
            if !wait
                || (timed_find
                    && if s["condition"] == "gone" {
                        answer["count"] == 0
                    } else {
                        answer["hits"].as_array().is_some_and(|a| !a.is_empty())
                    })
            {
                out["query"] = answer;
                break;
            }
            if answer == true {
                break;
            }
        }
        if out["reason"].is_string()
            || (s["first_change"] == true && out["revision"] != out["from"])
        {
            break;
        }
        if start.elapsed() >= limit {
            if s["condition"] != "time" {
                out["reason"] = json!("effect_timeout");
            }
            break;
        }
    }
    if let Some(ref mut old) = probe.initial
        && old.doc == tab.view.doc
        && old.rev != tab.view.rev
        && out["from"] != old.rev
    {
        let mut delta = old.update(tab.view.rows.clone(), ReadMode::Changes, false);
        delta["revision"] = json!(tab.view.rev);
        for key in ["reason", "query", "unconfirmed"] {
            if !out[key].is_null() {
                delta[key] = out[key].take();
            }
        }
        out = delta;
    }
    Ok(out)
}

fn canonical(key: &str) -> &str {
    match key {
        "Ctrl" => "Control",
        "Cmd" => "Meta",
        "Option" => "Alt",
        "Space" => " ",
        _ => key,
    }
}
fn modifier(key: &str) -> u32 {
    match key {
        "Alt" => 1,
        "Control" => 2,
        "Meta" => 4,
        "Shift" => 8,
        _ => 0,
    }
}
impl State {
    pub(super) fn has_held_input(&self) -> bool {
        self.button.is_some() || !self.held.is_empty()
    }

    pub(super) fn modifiers(&self) -> u32 {
        self.held.iter().fold(0, |mask, key| mask | modifier(key))
    }
}
fn key_meta(key: &str) -> Result<(String, u32)> {
    let (code, n) = match key {
        "Alt" => ("AltLeft", 18),
        "Control" => ("ControlLeft", 17),
        "Meta" => ("MetaLeft", 91),
        "Shift" => ("ShiftLeft", 16),
        "Enter" => ("Enter", 13),
        "Tab" => ("Tab", 9),
        "Backspace" => ("Backspace", 8),
        "Escape" => ("Escape", 27),
        "ArrowDown" => ("ArrowDown", 40),
        "ArrowUp" => ("ArrowUp", 38),
        "ArrowLeft" => ("ArrowLeft", 37),
        "ArrowRight" => ("ArrowRight", 39),
        "Home" => ("Home", 36),
        "End" => ("End", 35),
        "Delete" => ("Delete", 46),
        "PageUp" => ("PageUp", 33),
        "PageDown" => ("PageDown", 34),
        "Insert" => ("Insert", 45),
        " " => ("Space", 32),
        key if key.chars().count() == 1 => {
            let c = key.chars().next().unwrap().to_ascii_uppercase();
            let code = if c.is_ascii_alphabetic() {
                format!("Key{c}")
            } else if c.is_ascii_digit() {
                format!("Digit{c}")
            } else {
                String::new()
            };
            return Ok((code, c as u32));
        }
        _ => {
            if let Some(n) = key
                .strip_prefix('F')
                .and_then(|v| v.parse::<u32>().ok())
                .filter(|n| (1..=12).contains(n))
            {
                return Ok((key.to_string(), 111 + n));
            }
            return Err("unsupported key".into());
        }
    };
    Ok((code.to_string(), n))
}
fn chord(key: &str) -> Result<Vec<&str>> {
    let parts = if key == "+" {
        vec![key]
    } else {
        key.split('+').map(canonical).collect()
    };
    let mut seen = 0;
    for (i, k) in parts.iter().enumerate() {
        let mask = modifier(k);
        if (i + 1 < parts.len() && mask == 0) || seen & mask != 0 {
            return Err("invalid chord".into());
        }
        key_meta(k)?;
        seen |= mask;
    }
    Ok(parts)
}
async fn key_event(tab: &mut Tab, c: &mut Pipe, key: &str, down: bool) -> Result<()> {
    let (code, n) = key_meta(key)?;
    let held = tab.controls.held.iter().position(|k| k == key);
    if down == held.is_some() {
        return Err(if down { "key_held" } else { "key_not_held" }.into());
    }
    let mask = tab.controls.modifiers();
    let mods = if down {
        mask | modifier(key)
    } else {
        mask & !modifier(key)
    };
    let shifted = if mods & 8 != 0 && key.len() == 1 {
        // Match a US keyboard's shifted symbols, retaining physical codes.
        let plain = "`1234567890-=[]\\;',./";
        let symbols = "~!@#$%^&*()_+{}|:\"<>?";
        match plain.find(key) {
            Some(i) => symbols[i..i + 1].to_owned(),
            None => key.to_ascii_uppercase(),
        }
    } else {
        key.to_owned()
    };
    let mut event = json!({"type":if down {"keyDown"} else {"keyUp"},"code":code,"key":shifted,
        "windowsVirtualKeyCode":n,"modifiers":mods});
    if down && mods & 7 == 0 {
        if key == "Enter" {
            event["text"] = json!("\r")
        } else if key.chars().count() == 1 {
            event["text"] = json!(shifted)
        }
    }
    // Chromium on macOS uses Meta for native editing commands. Support
    // select-all with either platform's shortcut independently of the host.
    if down && matches!(mods, 2 | 4) && key.eq_ignore_ascii_case("a") {
        event["commands"] = json!(["selectAll"]);
    }
    tab.cmd(c, "Input.dispatchKeyEvent", event).await?;
    if let Some(i) = held {
        tab.controls.held.remove(i);
    } else {
        tab.controls.held.push(key.to_owned());
    }
    Ok(())
}
async fn keys(tab: &mut Tab, c: &mut Pipe, s: &V, kind: &str) -> Result<()> {
    let keys = chord(strfield(s, "key")?)?;
    if kind != "press" {
        return key_event(tab, c, keys[0], kind == "keydown").await;
    }
    if keys
        .iter()
        .any(|k| tab.controls.held.iter().any(|h| h == k))
    {
        return Err("key_held".into());
    }
    for key in &keys {
        key_event(tab, c, key, true).await?;
    }
    for key in keys.iter().rev() {
        key_event(tab, c, key, false).await?;
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq)]
struct Point(f64, f64);
impl Point {
    fn read(v: &V) -> Result<Self> {
        Ok(Self(num(v, "x")?, num(v, "y")?))
    }
}
async fn pointer(
    tab: &mut Tab,
    c: &mut Pipe,
    kind: &str,
    p: Point,
    button: &str,
    count: u8,
) -> Result<()> {
    let held = tab.controls.button.as_deref();
    match kind {
        "mousePressed" if held.is_some() => return Err("button_held".into()),
        "mouseReleased" if held != Some(button) => return Err("button_not_held".into()),
        _ => {}
    }
    let buttons = match (button, kind) {
        (_, "mouseReleased") => 0,
        ("left", _) => 1,
        ("right", _) => 2,
        ("middle", _) => 4,
        _ => 0,
    };
    let event = json!({"type":kind,"x":p.0,"y":p.1,"button":button,"buttons":buttons,
        "modifiers":tab.controls.modifiers(),"clickCount":count});
    tab.cmd(c, "Input.dispatchMouseEvent", event).await?;
    match kind {
        "mousePressed" => tab.controls.button = Some(button.to_owned()),
        "mouseReleased" => tab.controls.button = None,
        _ => {}
    }
    Ok(())
}
fn destination(tab: &Tab, value: &V) -> Result<V> {
    if value.is_u64() {
        return Ok(json!({"ref":value}));
    }
    let mut choices = tab.view.rows.iter().filter(|n| n["name"] == *value);
    let row = choices.next().ok_or("stale_ref")?;
    if choices.next().is_some() {
        return Err("ambiguous".into());
    }
    Ok(json!({"ref":row["id"]}))
}

pub(super) enum Input {
    Fallback,
    AlreadySet,
    Sent,
}

pub(super) async fn input(tab: &mut Tab, c: &mut Pipe, s: &V) -> Result<Input> {
    let k = strfield(s, "kind")?;
    match k {
        "press" | "keydown" | "keyup" => keys(tab, c, s, k).await?,
        "focus" | "blur" | "selecttext" => {
            tab.target(c, s, k).await?;
        }
        "down" | "up" => {
            let event = if k == "down" {
                "mousePressed"
            } else {
                "mouseReleased"
            };
            pointer(tab, c, event, Point::read(s)?, strfield(s, "button")?, 1).await?;
        }
        "hover" if tab.controls.button.is_some() || tab.controls.modifiers() != 0 => {
            let point = if s["ref"].is_null() {
                s.clone()
            } else {
                tab.target(c, s, k).await?
            };
            let button = tab.controls.button.clone().unwrap_or_else(|| "none".into());
            pointer(tab, c, "mouseMoved", Point::read(&point)?, &button, 0).await?;
        }
        "drag" if !s["to"].is_null() => {
            if tab.controls.button.is_some() {
                return Err("button_held".into());
            }
            let dest = destination(tab, &s["to"])?;
            let end = Point::read(&tab.target(c, &dest, k).await?)?;
            let start = Point::read(&tab.target(c, s, k).await?)?;
            pointer(tab, c, "mouseMoved", start, "none", 0).await?;
            // Scrolling either target, or a hover effect, can move the other.
            if end != Point::read(&tab.target(c, &dest, "verify").await?)?
                || start != Point::read(&tab.target(c, s, "verify").await?)?
            {
                return Err("target_moved".into());
            }
            pointer(tab, c, "mousePressed", start, "left", 1).await?;
            for i in 1..=15 {
                let t = i as f64 / 15.;
                let p = Point(
                    start.0 + (end.0 - start.0) * t,
                    start.1 + (end.1 - start.1) * t,
                );
                pointer(tab, c, "mouseMoved", p, "left", 0)
                    .await
                    .map_err(after_press)?;
            }
            pointer(tab, c, "mouseReleased", end, "left", 1)
                .await
                .map_err(after_press)?;
        }
        "click" | "dblclick" | "rightclick" | "check" | "uncheck" => {
            if tab.controls.button.is_some() {
                return Err("button_held".into());
            }
            if k == "click" && tab.controls.modifiers() == 0 {
                return Ok(Input::Fallback);
            }
            let point = if s["ref"].is_null() {
                s.clone()
            } else {
                tab.target(c, s, k).await?
            };
            if point["skip"] == true {
                return Ok(Input::AlreadySet);
            }
            let p = Point::read(&point)?;
            let button = if k == "rightclick" { "right" } else { "left" };
            for i in 1..=if k == "dblclick" { 2 } else { 1 } {
                // A first click can open a panel over the original control.
                // Never send the second click through to that new surface.
                if i == 2 {
                    match tab.target(c, s, "verify").await {
                        Ok(recheck) if Point::read(&recheck)? == p => {}
                        Ok(_) => break,
                        Err(e)
                            if matches!(
                                e.to_string().as_str(),
                                "stale_ref" | "disabled" | "occluded"
                            ) =>
                        {
                            break;
                        }
                        Err(e) => return Err(after_press(e)),
                    }
                }
                pointer(tab, c, "mousePressed", p, button, i)
                    .await
                    .map_err(|e| if i == 1 { e } else { after_press(e) })?;
                pointer(tab, c, "mouseReleased", p, button, i)
                    .await
                    .map_err(after_press)?;
            }
        }
        "drag" | "wheel" if tab.controls.button.is_some() => return Err("button_held".into()),
        _ => return Ok(Input::Fallback),
    }
    Ok(Input::Sent)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parse_guards() {
        for spec in [
            json!(["wait", "enabled", "Save", 10001]),
            json!(["find", "role", "button", "role", "button"]),
            json!(["down", "NaN", 0]),
            json!(["keydown", "Ctrl+a"]),
            json!(["press", "Ctrl++x"]),
            json!(["wait", "unknown", 1]),
            json!(["press", "Control+Ctrl+a"]),
        ] {
            assert!(command(spec.as_array().unwrap()).is_err(), "{spec}");
        }
        assert_eq!(chord("Ctrl+Shift+a").unwrap(), ["Control", "Shift", "a"]);
    }
}
