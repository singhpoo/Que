//! Optional host-granted file access, persistent Chromium storage and history.
use super::*;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Default)]
pub(crate) struct Options {
    profile: Option<PathBuf>,
    uploads: Option<PathBuf>,
    downloads: Option<PathBuf>,
    existing: HashSet<String>,
}

fn directory(key: &str, create: bool) -> Result<Option<PathBuf>> {
    let Some(path) = std::env::var_os(key) else {
        return Ok(None);
    };
    let path = PathBuf::from(path);
    if !path.is_absolute() {
        return Err(format!("{key} must be an absolute directory").into());
    }
    if create {
        fs::create_dir_all(&path)?;
    }
    if !path.is_dir() {
        return Err(format!("{key} must be a directory").into());
    }
    Ok(Some(path.canonicalize()?))
}

impl Options {
    pub(crate) fn from_env() -> Result<Self> {
        let mut opts = Self {
            profile: directory("BROWSER_PROFILE", true)?,
            uploads: directory("BROWSER_UPLOADS", false)?,
            downloads: directory("BROWSER_DOWNLOADS", true)?,
            existing: HashSet::new(),
        };
        let dirs = [&opts.profile, &opts.uploads, &opts.downloads];
        for (i, dir) in dirs.iter().enumerate() {
            if let Some(a) = dir {
                for b in dirs[i + 1..].iter().copied().flatten() {
                    if a.starts_with(b) || b.starts_with(a) {
                        return Err("profile, upload and download folders must be separate".into());
                    }
                }
            }
        }
        if let Some(path) = &opts.downloads {
            for entry in fs::read_dir(path)? {
                let name = entry?.file_name();
                opts.existing.insert(name.to_string_lossy().into_owned());
            }
        }
        Ok(opts)
    }

    pub(crate) fn user_data_dir<'a>(&'a self, ephemeral: &'a Path) -> &'a Path {
        self.profile.as_deref().unwrap_or(ephemeral)
    }

    pub(crate) fn persistent(&self) -> bool {
        self.profile.is_some()
    }

    fn completed(&self) -> Result<Vec<V>> {
        let Some(dir) = &self.downloads else {
            return Ok(vec![]);
        };
        let mut files = vec![];
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if name.ends_with(".crdownload")
                || name.starts_with('.')
                || self.existing.contains(&name)
            {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_file() {
                files.push(json!({"name":name,"bytes":meta.len()}));
            }
        }
        files.sort_unstable_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
        Ok(files)
    }
}

pub(super) async fn setup(c: &Pipe, context: &str) -> Result<()> {
    let mut args = match &c.workflow.downloads {
        Some(path) => json!({"behavior":"allow","downloadPath":path}),
        None => json!({"behavior":"deny"}),
    };
    if !context.is_empty() {
        args["browserContextId"] = json!(context);
    }
    c.send("", "Browser.setDownloadBehavior", args).await?;
    Ok(())
}

fn basename(name: &str) -> bool {
    Path::new(name).file_name().and_then(|n| n.to_str()) == Some(name)
        && !name.contains(['\\', '\0'])
}

pub(super) fn command(k: &str, a: &[V]) -> Result<V> {
    match (k, a) {
        ("back" | "forward" | "reload" | "url" | "title" | "downloads", []) => {
            Ok(json!({"kind":k}))
        }
        ("downloads", [name]) if name.as_str().is_some_and(basename) => {
            Ok(json!({"kind":k,"name":name}))
        }
        ("upload", [r, files @ ..]) if !files.is_empty() && files.len() <= 32 => {
            if !files.iter().all(|v| v.as_str().is_some_and(basename)) {
                return Err("upload requires file names without paths".into());
            }
            Ok(json!({"kind":k,"ref":r,"files":files}))
        }
        ("image", [x, y, w, h]) => {
            let number = |n: &V| -> Result<u64> {
                n.as_u64()
                    .filter(|&x| x <= 16384)
                    .ok_or_else(|| "invalid image region".into())
            };
            let (x, y, w, h) = (number(x)?, number(y)?, number(w)?, number(h)?);
            if w == 0 || h == 0 || w * h > 2_500_000 {
                return Err("invalid image dimensions".into());
            }
            Ok(
                json!({"kind":k,"clip":{"x":x,"y":y,"width":w,"height":h,"scale":1,"viewport":true}}),
            )
        }
        _ => Err(format!("invalid command or arguments: {}", json!(k)).into()),
    }
}

// Chromium clips in document coordinates, whereas the agent supplies
// viewport coordinates just like it does for point and move. Diagnostic
// fixtures may already supply absolute clips.
pub(super) async fn clip(tab: &Tab, c: &mut Pipe, request: &V) -> Result<V> {
    let mut result = request.clone();
    if request["viewport"] == true {
        let metrics = tab.cmd(c, "Page.getLayoutMetrics", json!({})).await?;
        let viewport = &metrics["cssVisualViewport"];
        result["x"] = json!(num(request, "x")? + num(viewport, "pageX")?);
        result["y"] = json!(num(request, "y")? + num(viewport, "pageY")?);
        result.as_object_mut().unwrap().remove("viewport");
    }
    Ok(result)
}

pub(super) async fn upload(tab: &Tab, c: &mut Pipe, step: &V) -> Result<()> {
    let dir = c.workflow.uploads.as_ref().ok_or("upload_denied")?;
    let names = step["files"].as_array().ok_or("upload_denied")?;
    if names.is_empty() || names.len() > 32 {
        return Err("upload_denied".into());
    }
    let mut files = vec![];
    for name in names {
        let path = dir.join(
            name.as_str()
                .filter(|n| basename(n))
                .ok_or("upload_denied")?,
        );
        if !path.symlink_metadata().is_ok_and(|m| m.is_file()) {
            return Err("upload_denied".into());
        }
        files.push(path);
    }
    let reference = step["ref"].as_u64().ok_or("stale_ref")?;
    let expression = format!("surface.fileInput({reference},{})", files.len() > 1);
    let mut args = json!({"expression":expression,"returnByValue":false});
    tab.world.as_ref().ok_or("context lost")?.select(&mut args);
    let reply = tab.cmd(c, "Runtime.evaluate", args).await?;
    let object = reply["result"]["objectId"]
        .as_str()
        .ok_or("invalid_file_input")?;
    let result = tab
        .cmd(
            c,
            "DOM.setFileInputFiles",
            json!({"objectId":object,"files":files}),
        )
        .await;
    if !c.has_dialog(&tab.session) {
        let _ = tab
            .cmd(c, "Runtime.releaseObject", json!({"objectId":object}))
            .await;
    }
    result.map(|_| ())
}

async fn reload(tab: &Tab, c: &mut Pipe) -> Result<V> {
    let tree = tab.cmd(c, "Page.getFrameTree", json!({})).await?;
    let frame = &tree["frameTree"]["frame"];
    let id = strfield(frame, "id")?;
    let previous = strfield(frame, "loaderId")?;
    let before = c.generation(&tab.session);
    // Chromium rejects the command if the main document changed since the
    // read. A later competing navigation can still win, so the agent keeps
    // queued input paused even after a successful load.
    tab.cmd(c, "Page.reload", json!({"loaderId":previous}))
        .await?;
    c.ready(&tab.session, id, before, pipe::Load::Reload { previous })
        .await?;
    Ok(json!({}))
}

// An app's own Back button can reach the internal entry without using our
// guarded Back command. Confirm the exact entry, not the label or URL alone.
// A missing or late diagnostic must never discard the original action receipt.
pub(super) async fn returned_to_start(tab: &mut Tab, c: &Pipe) -> bool {
    let Some(id) = tab.startup_entry else {
        return false;
    };
    let Some(revision) = c.blank_revision(&tab.session) else {
        return false;
    };
    if tab.frame.is_some() || c.has_dialog(&tab.session) {
        return false;
    }
    // A full view and URL query often follow the same pause. Invalidate
    // automatically on the next main-frame history event, including pushState.
    if let Some((checked, answer)) = tab.startup_check
        && checked == revision
    {
        return answer;
    }
    let read = c.send(&tab.session, "Page.getNavigationHistory", json!({}));
    let Ok(Ok(history)) = timeout(Duration::from_millis(100), read).await else {
        return false;
    };
    if c.blank_revision(&tab.session) != Some(revision) {
        return false;
    }
    let confirmed = history["currentIndex"] == 0
        && history["entries"][0]["id"] == id
        && history["entries"][0]["url"] == "about:blank"
        && history["entries"][1]["id"].is_i64();
    tab.startup_check = Some((revision, confirmed));
    confirmed
}

// History entries can be same-document. A popstate handler can send the
// browser somewhere else before we even receive the command reply.
async fn history(tab: &Tab, c: &mut Pipe, op: &str) -> Result<V> {
    let mut entry = None;
    let mut old_loader = V::Null;
    if op == "reload" {
        old_loader =
            tab.cmd(c, "Page.getFrameTree", json!({})).await?["frameTree"]["frame"]["loaderId"]
                .clone();
        tab.cmd(c, "Page.reload", json!({})).await?;
    } else {
        let mut history = tab.cmd(c, "Page.getNavigationHistory", json!({})).await?;
        let i = history["currentIndex"].as_i64().ok_or("no_history")?;
        let j = i + if op == "back" { -1 } else { 1 };
        let index = usize::try_from(j).map_err(|_| "no_history")?;
        let id = history["entries"][index]["id"]
            .as_i64()
            .ok_or("no_history")?;
        // Hold the entire batch before dispatch. The page and its Forward
        // entries must remain usable after the agent cancels this Back.
        if op == "back"
            && tab.startup_entry == Some(id)
            && history["entries"][index]["url"] == "about:blank"
        {
            return Err("no_history".into());
        }
        let before = c.history_state(&tab.session);
        entry = Some((id, history["entries"][index]["url"].take(), before.0));
        tab.cmd(c, "Page.navigateToHistoryEntry", json!({"entryId":id}))
            .await?;
        // Avoid querying an inactive target in the middle of a renderer
        // swap. Keep a short fallback for history entries in child frames.
        c.wait_history(&tab.session, before, false).await;
    }
    // A page can immediately push another entry, jump forward again, or
    // replace the requested URL in place. Surface that page for review.
    // A child frame, another worker, or an old readyState is insufficient.
    let start = Instant::now();
    let mut races = 0;
    loop {
        let state = c.history_state(&tab.session);
        let mut diverted = false;
        let changed = if let Some((id, url, before)) = &entry {
            // During a renderer swap the target can be briefly inactive.
            // Retry only this read on the same attached session, never the
            // history action. A real detach or a dialog still stops us.
            let nav = match tab.cmd(c, "Page.getNavigationHistory", json!({})).await {
                Err(e)
                    if e.to_string().contains("Not attached to an active page")
                        && c.owns_live_session(&tab.session)
                        && !c.has_dialog(&tab.session)
                        && start.elapsed() < Duration::from_secs(10) =>
                {
                    c.wait_history(&tab.session, state, false).await;
                    continue;
                }
                read => read?,
            };
            let i = nav["currentIndex"]
                .as_u64()
                .ok_or("invalid history index")? as usize;
            let current = &nav["entries"][i];
            let arrived = current["id"] == *id;
            diverted = !arrived || (url.is_string() && current["url"] != *url);
            arrived || (state.0 != *before && current["id"].is_number())
        } else {
            tab.cmd(c, "Page.getFrameTree", json!({})).await?["frameTree"]["frame"]["loaderId"]
                != old_loader
        };
        if changed
            && tab
                .eval(c, "document.readyState==='complete'", false)
                .await
                .unwrap_or_default()
                == true
        {
            // A navigation crossed the read. Recheck immediately, with a
            // limit for pages that continually rewrite their own URL.
            if state.0 != c.history_state(&tab.session).0 {
                races += 1;
                if races <= 2 {
                    continue;
                }
                diverted = true;
            }
            return Ok(if diverted {
                json!({"history_changed": true})
            } else {
                json!({})
            });
        }
        if c.has_dialog(&tab.session) {
            return Err("dialog".into());
        }
        if start.elapsed() > Duration::from_secs(10) {
            return Err("history timeout".into());
        }
        c.wait_history(&tab.session, state, changed).await;
    }
}

pub(super) async fn request(tab: &Tab, c: &mut Pipe, q: &V) -> Result<V> {
    let op = strfield(q, "op")?;
    match op {
        "url" | "title" => {
            let expr = if op == "url" {
                "location.href"
            } else {
                "document.title"
            };
            let value = tab.eval(c, expr, true).await?;
            Ok(json!({(op):value}))
        }
        "downloads" => {
            if c.workflow.downloads.is_none() {
                return Ok(json!({"downloads":{"enabled":false}}));
            }
            let start = Instant::now();
            loop {
                let files = c.workflow.completed()?;
                if q["name"].is_null() || files.iter().any(|f| f["name"] == q["name"]) {
                    return Ok(json!({"downloads":files}));
                }
                if start.elapsed() > Duration::from_secs(3) {
                    return Ok(json!({"downloads":files,"reason":"download_timeout"}));
                }
                sleep(Duration::from_millis(20)).await;
            }
        }
        "reload" if std::env::var_os("BROWSER_PORTABLE_ENGINE").is_none() => {
            timeout(Duration::from_secs(10), reload(tab, c))
                .await
                .map_err(|_| "history timeout")?
        }
        "back" | "forward" | "reload" => history(tab, c, op).await,
        _ => Err("unknown workflow operation".into()),
    }
}
