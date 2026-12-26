mod agent;
mod controls;
#[cfg(test)]
mod delta_tests;
mod diagnostics;
mod pipe;
mod windows;
mod workflow;
use pipe::{Pipe, Result};
use serde_json::{Value as V, json};
use std::{
    collections::{HashMap, HashSet},
    io::{self, BufRead, Write},
    time::{Duration, Instant},
};
use tokio::time::{sleep, timeout};
fn strfield<'a>(v: &'a V, k: &str) -> Result<&'a str> {
    v[k].as_str().ok_or_else(|| format!("expected {k}").into())
}
fn num(v: &V, k: &str) -> Result<f64> {
    v[k].as_f64().ok_or_else(|| format!("expected {k}").into())
}
fn id(n: &V) -> u64 {
    n["id"].as_u64().unwrap()
}
fn actionable(n: &V) -> bool {
    n["action"] == true
        // A page can override the role on a real single-select picker.
        || n["menuOpen"] == true
        || matches!(
            n["role"].as_str(),
            Some("dialog" | "alertdialog" | "menu" | "panel" | "alert" | "frame" | "listbox")
        )
}
// This error is created only by a pre-dispatch target check. A CDP
// failure, a second click or an uncertain send must never be replayed.
#[derive(Debug)]
struct Blocked(&'static str);
const WAIT_FOR_SCROLL: u32 = u32::MAX;
impl std::fmt::Display for Blocked {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for Blocked {}

// A second hit test can fail after the page already handled pointerdown.
// Never expose this as a retryable preflight failure, even on a new mask.
fn after_press(e: Box<dyn std::error::Error>) -> Box<dyn std::error::Error> {
    format!("partial pointer input: {e}").into()
}

#[derive(Default, Clone)]
struct View {
    // Worker-local identity follows the view through tab and frame swaps.
    // Frame list positions, document numbers and revisions can all collide.
    context: u64,
    positions: HashMap<u64, usize>,
    // Omitted at the initial brief read. While hidden, keep the exact
    // original row so only a byte-equivalent restoration can be summarized.
    // Membership is bounded by the initial index and can only shrink.
    brief: Option<HashMap<u64, Option<V>>>,
    doc: u64,
    rev: u64,
    rows: Vec<V>,
    initialized: bool,
    // A delivered refresh invalidates this view until its next snapshot.
    needs_full: bool,
    folded: HashSet<u64>,
    viewport: bool,
}
// A preview can surface the same edit failure twice. Prioritize a failed
// selection only if that menu's labels were the *sole* newly offered UI.
#[derive(Default)]
enum NewUi {
    #[default]
    None,
    Menu(u64),
    Other,
}
impl NewUi {
    fn observe(&mut self, n: &V, old: Option<&V>) {
        if matches!(self, Self::Other) || !actionable(n) {
            return;
        }
        let Some(prev) = old else {
            *self = Self::Other;
            return;
        };
        if prev["role"] != n["role"]
            || (n["action"] == true && prev["action"] != true)
            || prev["name"] != n["name"]
            || prev["text"] != n["text"]
            || prev["parent"] != n["parent"]
            || (prev["disabled"] == true && n["disabled"] != true)
            || (n["menuOpen"] == true && prev["menuOpen"] != true)
        {
            *self = Self::Other;
        } else if reveals_choices(n, prev) {
            *self = if matches!(self, Self::None) {
                Self::Menu(id(n))
            } else {
                Self::Other
            };
        }
    }
    fn pause(&self, out: &mut V) -> bool {
        if matches!(self, Self::None) {
            return false;
        }
        out["reason"] = json!("new_ui");
        if let Self::Menu(reference) = self {
            out["menu_change"] = json!(reference);
        }
        true
    }
}

// A dependent dropdown may offer new actions without replacing the
// element. Changing only the current selection is a normal edit.
fn reveals_choices(row: &V, previous: &V) -> bool {
    let Some(choices) = row["choices"].as_array() else {
        return false;
    };
    let old = previous["choices"].as_array().map_or(&[][..], |v| &v[..]);
    choices.iter().enumerate().any(|(i, option)| {
        option["disabled"] != true && old.get(i).is_none_or(|prior| !same_choice(option, prior))
    })
}
fn same_choice(option: &V, prior: &V) -> bool {
    ["label", "group", "clipped", "disabled"]
        .into_iter()
        .all(|key| prior[key] == option[key])
}
impl View {
    // Only the compact transcript may reuse a previously delivered menu.
    // Structured upserts stay complete so a host can replace the whole row.
    fn kept_choices<'a>(&self, out: &mut V, changed: impl Iterator<Item = &'a V>) {
        if self.brief.is_some() || self.viewport || !self.folded.is_empty() {
            return;
        }
        for row in changed {
            let Some(next) = row["choices"].as_array().filter(|v| !v.is_empty()) else {
                continue;
            };
            let Some(&index) = self.positions.get(&id(row)) else {
                continue;
            };
            let prior = &self.rows[index];
            if let Some(old) = prior["choices"].as_array()
                && prior["nextChoice"] == row["nextChoice"]
                && next.len() == old.len()
                && next.iter().zip(old).all(|(a, b)| same_choice(a, b))
            {
                out["kept_choices"][id(row).to_string()] = json!(true);
            }
        }
    }
    // Some pages redraw a toolbar after checking media or fullscreen state.
    // This is only a proof about the indexed controls. Never reuse a removed
    // handle, and never infer equivalence across a partial view or a re-order.
    fn same_buttons(&self, rows: &[V]) -> bool {
        self.brief.is_none()
            && self.folded.is_empty()
            && !self.viewport
            && self.rows.len() == rows.len()
            && self.rows.iter().zip(rows).all(|(prev, next)| {
                if prev == next {
                    return true;
                }
                if prev["role"] != "button"
                    || prev["focus"] == true
                    || self.positions.contains_key(&id(next))
                {
                    return false;
                }
                let mut copy = prev.clone();
                copy["id"] = next["id"].clone();
                copy == *next
            })
    }
    // No order vector means the renderer guarantees unchanged membership and
    // order. Validate the whole patch before advancing any state. Only clone
    // the changed rows for the caller. Structural updates still use update().
    fn patch(&mut self, changes: Vec<V>) -> Result<V> {
        let mut previous = None;
        let mut ui = NewUi::default();
        for row in &changes {
            let index = self
                .positions
                .get(&id(row))
                .copied()
                .ok_or("unknown patch node")?;
            if previous.is_some_and(|last| index <= last) {
                return Err("unordered patch".into());
            }
            previous = Some(index);
            ui.observe(row, Some(&self.rows[index]));
        }
        let from = self.rev;
        self.rev += u64::from(!changes.is_empty());
        let mut out = json!({"from":from,"revision":self.rev,"document":self.doc});
        if !changes.is_empty() {
            self.kept_choices(&mut out, changes.iter());
            for row in &changes {
                if let Some(omitted) = &mut self.brief {
                    omitted.remove(&id(row));
                }
                self.rows[self.positions[&id(row)]] = row.clone();
            }
            out["upsert"] = V::Array(changes);
        }
        ui.pause(&mut out);
        Ok(out)
    }
    fn snapshot(&mut self, mode: ReadMode, out: &mut V) {
        if matches!(mode, ReadMode::Brief) {
            agent::brief(self, out)
        } else {
            out["nodes"] = json!(self.rows);
        }
    }
    fn update(&mut self, rows: Vec<V>, mode: ReadMode, new_doc: bool) -> V {
        let full = mode.full();
        let from = self.rev;
        if full || new_doc {
            self.brief = None;
        }
        if new_doc {
            self.doc += 1;
            self.rows.clear();
            self.positions.clear();
        }
        if full && (new_doc || !self.initialized) {
            self.rev += 1;
            self.folded.clear();
            self.positions
                .extend(rows.iter().enumerate().map(|(i, n)| (id(n), i)));
            self.rows = rows;
            self.initialized = true;
            let mut out = json!({"from":from,"revision":self.rev,"document":self.doc});
            self.snapshot(mode, &mut out);
            return out;
        }
        let old = |k| self.positions.get(&k).map(|&i| &self.rows[i]);
        let ids: HashSet<_> = rows.iter().map(id).collect();
        let mut removed: Vec<_> = self
            .rows
            .iter()
            .map(id)
            .filter(|i| !ids.contains(i))
            .collect();
        let mut changed: Vec<_> = rows.iter().filter(|r| old(id(r)) != Some(*r)).collect();
        let mut ui = NewUi::default();
        for n in &changed {
            ui.observe(n, old(id(n)));
            if matches!(ui, NewUi::Other) {
                break;
            }
        }
        let order: Vec<_> = self
            .rows
            .iter()
            .map(id)
            .filter(|i| ids.contains(i))
            .collect();
        let moved = order.iter().copied().ne(rows.iter().map(id));
        if !changed.is_empty() || !removed.is_empty() || moved || new_doc || !self.initialized {
            self.rev += 1
        }
        let mut out = json!({"from":from,"revision":self.rev,"document":self.doc});
        // Splice offsets are relative to the complete tree. Rebase an outline
        // before exposing any structural delta or newly changed folded row.
        let expand = !self.folded.is_empty()
            && !new_doc
            && (moved
                || !removed.is_empty()
                || changed.iter().any(|n| self.folded.contains(&id(n))));
        if full || new_doc || expand {
            self.folded.clear();
        }
        let snapshot = full || !self.initialized || expand;
        if snapshot {
            if expand && !full {
                ui.pause(&mut out);
            }
        } else if new_doc {
            out["refresh"] = json!("document");
            out["reason"] = json!("navigation");
        } else {
            if ui.pause(&mut out) && !removed.is_empty() && self.same_buttons(&rows) {
                out["same_buttons"] = json!(true);
            }
            // ARIA modals often hide the entire page and restore it on
            // dismissal. Never repeat omitted background rows that return
            // unchanged. The guard above always sees the unfiltered data.
            if let Some(omitted) = &mut self.brief {
                let old_count = removed.len();
                removed.retain(|k| {
                    if let Some(entry) = omitted.get_mut(k) {
                        *entry = Some(self.rows[self.positions[k]].clone());
                        return false;
                    }
                    true
                });
                let hidden = old_count - removed.len();
                let old_count = changed.len();
                changed.retain(|row| {
                    let key = id(row);
                    if let Some(entry) = omitted.get_mut(&key)
                        && entry.as_ref() == Some(*row)
                    {
                        *entry = None;
                        return false;
                    }
                    omitted.remove(&key);
                    true
                });
                let restored = old_count - changed.len();
                if hidden + restored > 0 {
                    out["brief"] = json!({"hidden":hidden,"restored":restored});
                }
            }
            if !changed.is_empty() {
                self.kept_choices(&mut out, changed.iter().copied());
                out["upsert"] = json!(changed)
            }
            if !removed.is_empty() {
                out["remove"] = json!(removed)
            }
            if moved && self.brief.is_none() {
                // Encode the changed middle only. The caller applies removals first.
                let current: Vec<_> = rows.iter().map(id).collect();
                let prefix = order
                    .iter()
                    .zip(&current)
                    .take_while(|(x, y)| x == y)
                    .count();
                let suffix = order[prefix..]
                    .iter()
                    .rev()
                    .zip(current[prefix..].iter().rev())
                    .take_while(|(x, y)| x == y)
                    .count();
                // A pure append already follows the order of upserts.
                if prefix != order.len() {
                    out["splice"] = json!([
                        prefix,
                        order.len() - prefix - suffix,
                        &current[prefix..current.len() - suffix]
                    ]);
                }
            }
        }
        self.positions.clear();
        self.positions
            .extend(rows.iter().enumerate().map(|(i, n)| (id(n), i)));
        self.rows = rows;
        self.initialized = true;
        if snapshot {
            self.snapshot(mode, &mut out);
        }
        out
    }
}
#[derive(Clone, Copy)]
enum ReadMode {
    Changes,
    Snapshot,
    Brief,
    // An interrupted evaluation may still advance the renderer index. Read
    // all its rows, then diff against the last view delivered to the caller.
    Reconcile,
}
impl ReadMode {
    fn full(self) -> bool {
        matches!(self, Self::Snapshot | Self::Brief)
    }
    fn requested(full: bool) -> Self {
        if full { Self::Snapshot } else { Self::Changes }
    }
}
#[derive(Default)]
struct Tab {
    controls: controls::State,
    // Chromium retains the agent's internal startup page in session history.
    // Identify it by entry ID. A user can explicitly open the same URL.
    startup_entry: Option<i64>,
    startup_check: Option<(u64, bool)>,
    target_id: String,
    frame: Option<String>,
    route: windows::Route,
    session: String,
    context: String,
    world: Option<pipe::World>,
    loader: String,
    view: View,
    // Parked main document's last view delivered as ordinary frame rows.
    preview_base: Option<View>,
}
impl Tab {
    // Only a fresh, explicit click of a surviving reference can opt in.
    // Do not generalize this to keys, a name lookup, frames or post-click UI.
    fn permits_remount(&self, step: &V, delta: &V) -> bool {
        step["allow_remounts"] == true
            && delta["unconfirmed"].is_null()
            && step["kind"] == "click"
            && self.frame.is_none()
            && self.controls.modifiers() == 0
            && delta["reason"] == "new_ui"
            && delta["same_buttons"] == true
            && step["ref"].as_u64().is_some_and(|r| {
                self.view.positions.contains_key(&r)
                    && !delta["upsert"]
                        .as_array()
                        .is_some_and(|rows| rows.iter().any(|n| id(n) == r))
            })
    }
    async fn set_viewport(&self, c: &Pipe, dimensions: &V) -> Result<V> {
        c.send(&self.session, "Emulation.setDeviceMetricsOverride",
            json!({"width":dimensions["width"],"height":dimensions["height"],"deviceScaleFactor":dimensions["scale"],"mobile":false})).await
    }

    // Only independent initialization commands run concurrently. No agent
    // input starts until every prerequisite has succeeded.
    async fn setup(&self, c: &Pipe, dimensions: &V, offline: bool) -> Result<()> {
        let s = &self.session;
        tokio::try_join!(
            async {
                c.send(s, "Page.enable", json!({})).await?;
                if std::env::var_os("BROWSER_PORTABLE_ENGINE").is_none() {
                    c.send(s, "Page.setLifecycleEventsEnabled", json!({"enabled":true}))
                        .await?;
                }
                Result::Ok(())
            },
            c.send(s, "Runtime.enable", json!({})),
            diagnostics::attach(c, s, offline),
            self.set_viewport(c, dimensions)
        )?;
        Ok(())
    }

    async fn cmd(&self, cdp: &mut Pipe, m: &str, p: V) -> Result<V> {
        let mut p = p;
        if self.frame.is_some()
            && m == "Input.dispatchMouseEvent"
            && let Some(local) = windows::translate(self, cdp, &mut p).await?
        {
            return cdp.send(&self.route.session, m, local).await;
        }
        let local = m.starts_with("Runtime.")
            || m.starts_with("DOM.")
            || matches!(m, "Page.getFrameTree" | "Page.createIsolatedWorld");
        let session = if local && !self.route.session.is_empty() {
            &self.route.session
        } else {
            &self.session
        };
        cdp.send(session, m, p).await
    }
    async fn eval(&self, cdp: &mut Pipe, expr: &str, isolated: bool) -> Result<V> {
        let mut args = json!({"expression":expr,"returnByValue":true,"awaitPromise":true});
        if isolated {
            self.world.as_ref().ok_or("context lost")?.select(&mut args);
        }
        let mut r = self.cmd(cdp, "Runtime.evaluate", args).await?;
        if !r["exceptionDetails"].is_null() {
            return Err(format!(
                "page evaluation: {}",
                r["exceptionDetails"]["exception"]["description"]
            )
            .into());
        }
        Ok(r["result"]["value"].take())
    }
    async fn read(&mut self, cdp: &mut Pipe, full: bool) -> Result<V> {
        self.observe(cdp, full, 0).await
    }
    async fn observe(&mut self, cdp: &mut Pipe, full: bool, wait: u32) -> Result<V> {
        self.observe_scope(cdp, ReadMode::requested(full), wait, None, None)
            .await
    }
    // Verify native edits in the same call that reads the next delta. The
    // host knows only which references need checking, never private labels
    // or option values from the renderer's confirmation records.
    async fn observe_fields(&mut self, c: &mut Pipe, wait: u32, fields: &V) -> Result<V> {
        if !fields.is_array() {
            return self.observe(c, false, wait).await;
        }
        let read = json!({"kind":"confirm","verify_fields":fields});
        let mut probe = controls::Probe::new(&read);
        let mut out = self
            .observe_scope(c, ReadMode::Changes, wait, None, Some(&mut probe))
            .await?;
        if out["answer"] != true && out["reason"].is_null() {
            out["reason"] = json!("value_unconfirmed");
        }
        Ok(out)
    }
    async fn observe_click(&mut self, c: &mut Pipe, reference: u64, fields: &V) -> Result<V> {
        let read = json!({"kind":"aim","ref":reference,"verify_fields":fields});
        let mut probe = controls::Probe::new(&read);
        let mut out = self
            .observe_scope(c, ReadMode::Changes, 0, None, Some(&mut probe))
            .await?;
        // A replacement world can supply fresh rows but cannot confirm an
        // edit on the old page. A probe without a usable point still
        // explicitly acknowledges the checks before normal targeting.
        if fields.is_array() && out["answer"].is_null() && out["reason"].is_null() {
            out["reason"] = json!("value_unconfirmed");
        }
        Ok(out)
    }
    async fn observe_scope(
        &mut self,
        cdp: &mut Pipe,
        mode: ReadMode,
        wait: u32,
        viewport: Option<bool>,
        query: Option<&mut controls::Probe<'_>>,
    ) -> Result<V> {
        let scan = !matches!(mode, ReadMode::Changes);
        // Each worker has a disjoint sequence of refs shared by its tabs and frames.
        let scope = match viewport {
            Some(true) => "true",
            Some(false) => "false",
            None => "null",
        };
        let floor = cdp.next_ref.unwrap_or(0);
        let mut replacing_document = false;
        // Context ids are scoped to this session. A navigation invalidates
        // the isolated world, so no frame-tree roundtrip on the hot path.
        if self.world.is_some() {
            let expr = if let Some(probe) = &query {
                format!("surface.probe({},{wait},{floor})", probe.step)
            } else if wait == WAIT_FOR_SCROLL {
                format!(r#"surface.take({scan},"scroll",{scope},{floor})"#)
            } else {
                format!("surface.take({scan},{wait},{scope},{floor})")
            };
            match self.eval(cdp, &expr, true).await {
                Ok(mut packet) if query.is_some() => {
                    query.unwrap().checkpoint(&self.view, &packet);
                    let mut out =
                        self.apply(cdp, packet["patch"].take(), ReadMode::Changes, false)?;
                    if out["reason"] == "new_ui"
                        && packet["changedField"].is_u64()
                        && out["menu_change"] == packet["changedField"]
                    {
                        packet["failed"] = packet["changedField"].take();
                    }
                    if packet["failed"].is_u64() {
                        out["unconfirmed"] = packet["failed"].take();
                        // A changed selection can also reveal a new label in
                        // the preview. Keep the edit failure non-resumable.
                        if out["reason"].is_null()
                            || (out["reason"] == "new_ui"
                                && out["menu_change"] == out["unconfirmed"])
                        {
                            out["reason"] = json!("value_unconfirmed");
                        }
                    }
                    // Read-only answers can accompany a UI interruption.
                    // Never carry an answer across a popup or navigation.
                    if out["reason"].is_null() || out["reason"] == "new_ui" {
                        out["answer"] = packet["answer"].take();
                    }
                    // No buffered result survives a popup or change of view.
                    if out["reason"].is_null() && packet["reads"].is_array() {
                        out["reads"] = packet["reads"].take();
                    }
                    return Ok(out);
                }
                Ok(packet) => return self.apply(cdp, packet, mode, false),
                Err(e)
                    if self.frame.is_none()
                        && e.to_string()
                            .contains("Inspected target navigated or closed")
                        && cdp
                            .replaced(&self.session, &self.target_id, &self.loader)
                            .await =>
                {
                    // Rebuild only the observation. Never repeat an input
                    // that preceded it or interpret a detach as a new page.
                    self.world = None;
                    replacing_document = true;
                }
                Err(e)
                    if (e.to_string().to_ascii_lowercase().contains("context")
                        || e.to_string()
                            .contains("ReferenceError: surface is not defined"))
                        && !cdp.has_dialog(&self.session) =>
                {
                    self.world = None;
                }
                Err(e) => {
                    // At most two 4096-row walks (page, then viewport)
                    // can have assigned refs if the reply was interrupted.
                    if let Some(n) = cdp.next_ref.as_mut() {
                        *n += 8192 * cdp.stride;
                    }
                    return Err(e);
                }
            }
        }
        let tree = self.cmd(cdp, "Page.getFrameTree", json!({})).await?;
        let frame = windows::frame(&tree["frameTree"], self.frame.as_deref())?;
        let loader = strfield(frame, "loaderId")?;
        let fresh = loader != self.loader;
        if replacing_document && !fresh {
            return Err("navigation changed during observation".into());
        }
        debug_assert!(self.world.is_none());
        let ctx = self
            .cmd(
                cdp,
                "Page.createIsolatedWorld",
                json!({"frameId":frame["id"],"worldName":"que"}),
            )
            .await?;
        let session = if self.route.session.is_empty() {
            &self.session
        } else {
            &self.route.session
        };
        let id = ctx["executionContextId"]
            .as_i64()
            .ok_or("missing isolated world")?;
        self.world = Some(cdp.world(session, id, strfield(frame, "id")?)?);
        let base = cdp.next_ref.unwrap_or(self.view.doc * 1_000_000);
        let mut script = format!(
            "globalThis.firstRef={};globalThis.refStep={};globalThis.queChoices={};{}",
            base,
            cdp.stride,
            json!(cdp.choices),
            include_str!("surface.js").replace("/* SEMANTICS */", include_str!("semantic.js"))
        );
        let wait = if self.frame.is_some() {
            r#""frame""#
        } else {
            "0"
        };
        let first = format!("surface.take(true,{wait},{scope},{floor})");
        // Chromium can install the reader and deliver the initial rows
        // in one evaluation. The portable bridge installs a private handle
        // first and accepts only a separate, structured read request.
        let packet = if matches!(self.world, Some(pipe::World::Portable(_))) {
            self.eval(cdp, &script, true).await?;
            self.eval(cdp, &first, true).await
        } else {
            script.push_str("\n;");
            script.push_str(&first);
            self.eval(cdp, &script, true).await
        };
        if packet.is_err() {
            self.world = None;
            if let Some(n) = cdp.next_ref.as_mut() {
                *n += 8192 * cdp.stride;
            }
        } else {
            self.loader = loader.to_owned();
        }
        self.apply(cdp, packet?, mode, fresh)
    }
    fn apply(&mut self, cdp: &mut Pipe, mut packet: V, mode: ReadMode, fresh: bool) -> Result<V> {
        let mode = if packet["viewport"] == true && matches!(mode, ReadMode::Brief) {
            ReadMode::Snapshot
        } else {
            mode
        };
        let full = mode.full();
        if packet["rows"].is_array() || packet["viewport"] == true {
            self.view.viewport = packet["viewport"] == true;
        }
        if let (Some(cursor), Some(high)) = (cdp.next_ref.as_mut(), packet["high"].as_u64()) {
            *cursor = (*cursor).max(high);
        }
        let mut result = if packet.is_null() {
            json!({"from":self.view.rev,"document":self.view.doc,"revision":self.view.rev})
        } else if !full
            && !fresh
            && packet["order"].is_null()
            && packet["put"].as_array().is_some_and(|rows| {
                self.view.folded.is_empty()
                    || !rows.iter().any(|row| self.view.folded.contains(&id(row)))
            })
        {
            self.view
                .patch(std::mem::take(packet["put"].as_array_mut().unwrap()))?
        } else {
            let rows = if let Some(all) = packet["rows"].as_array_mut() {
                std::mem::take(all)
            } else {
                let mut changed: HashMap<_, _> =
                    std::mem::take(packet["put"].as_array_mut().ok_or("missing patch")?)
                        .into_iter()
                        .map(|n| (id(&n), n))
                        .collect();
                if let Some(ids) = packet["order"].as_array() {
                    let prev: HashMap<_, _> = self.view.rows.iter().map(|n| (id(n), n)).collect();
                    ids.iter()
                        .map(|i| {
                            let k = i.as_u64().ok_or("invalid order")?;
                            changed
                                .remove(&k)
                                .or_else(|| prev.get(&k).map(|n| (*n).clone()))
                                .ok_or("unknown node")
                        })
                        .collect::<std::result::Result<Vec<_>, _>>()?
                } else {
                    self.view
                        .rows
                        .iter()
                        .map(|n| changed.remove(&id(n)).unwrap_or_else(|| n.clone()))
                        .collect()
                }
            };
            self.view.update(rows, mode, fresh)
        };
        if packet["viewport"] == true {
            result["viewport"] = json!(true);
        }
        if cdp.take_popup(&self.session) {
            result["reason"] = json!("popup")
        }
        Ok(result)
    }
    async fn target(&self, c: &mut Pipe, step: &V, kind: &str) -> Result<V> {
        let reference = step["ref"].as_u64().ok_or("invalid reference")?;
        if !self.view.positions.contains_key(&reference) {
            return Err("stale_ref".into());
        }
        // Preflight before focus and selection can fire any page handlers.
        if self.frame.is_some() && matches!(kind, "fill" | "focus" | "selecttext") {
            let mut point = self.local_target(c, reference, "preflight").await?;
            if let Err(e) = windows::translate(self, c, &mut point).await {
                if e.to_string() == "occluded" {
                    return Err(Blocked("occluded").into());
                }
                return Err(e);
            }
        }
        self.local_target(c, reference, kind).await
    }
    async fn local_target(&self, c: &mut Pipe, reference: u64, kind: &str) -> Result<V> {
        let args = format!("surface.target({reference},{},true)", json!(kind));
        let t = self.eval(c, &args, true).await?;
        if let Some(err) = t["error"].as_str() {
            if !matches!(kind, "verify" | "rect" | "drag") {
                match err {
                    "state_changed" => return Err(Blocked("state_changed").into()),
                    "occluded" => return Err(Blocked("occluded").into()),
                    "target_moving" => return Err(Blocked("target_moving").into()),
                    _ => {}
                }
            }
            return Err(err.to_string().into());
        }
        Ok(t)
    }
    async fn key(&self, c: &mut Pipe, key: &str) -> Result<()> {
        let (code, n) = match key {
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
            " " => ("Space", 32),
            _ => (
                "",
                key.to_ascii_uppercase().chars().next().ok_or("empty key")? as u32,
            ),
        };
        if code.is_empty() && key.chars().count() != 1 {
            return Err("unsupported key".into());
        }
        for phase in ["keyDown", "keyUp"] {
            let text = if phase == "keyUp" {
                ""
            } else if key == "Enter" {
                "\r"
            } else if key.chars().count() == 1 {
                key
            } else {
                ""
            };
            self.cmd(
                c,
                "Input.dispatchKeyEvent",
                json!({"type":phase,"key":key,"code":code,"windowsVirtualKeyCode":n,"text":text}),
            )
            .await?;
        }
        Ok(())
    }
    fn mouse_event(kind: &str, x: f64, y: f64, down: bool) -> V {
        let mut args = json!({"type":kind,"x":x,"y":y,"button":if down||kind=="mouseReleased"{"left"}else{"none"},"buttons":if down{1}else{0}});
        if kind != "mouseMoved" {
            args["clickCount"] = json!(1)
        }
        args
    }
    async fn mouse(&self, c: &mut Pipe, kind: &str, x: f64, y: f64, down: bool) -> Result<()> {
        let args = Self::mouse_event(kind, x, y, down);
        self.cmd(c, "Input.dispatchMouseEvent", args).await?;
        Ok(())
    }
    // False means a check was already satisfied and sent no event.
    async fn input(&mut self, c: &mut Pipe, step: &V, checked_click: Option<&V>) -> Result<bool> {
        let kind = strfield(step, "kind")?;
        // Selecting a frame sets the reader, not the browser keyboard focus.
        // Do not type into the parent or a sibling by mistake.
        if self.frame.is_some()
            && matches!(kind, "type" | "press" | "keydown")
            && self
                .eval(
                    c,
                    "document.hasFocus() && !(document.activeElement instanceof HTMLIFrameElement)",
                    true,
                )
                .await?
                != true
        {
            return Err("frame_not_focused".into());
        }
        match controls::input(self, c, step).await? {
            controls::Input::AlreadySet => return Ok(false),
            controls::Input::Sent => return Ok(true),
            controls::Input::Fallback => {}
        }
        match kind {
            "upload" => workflow::upload(self, c, step).await?,
            "fill" | "type" => {
                let text = strfield(step, "text")?;
                if kind == "fill" {
                    self.target(c, step, kind).await?;
                }
                if text.is_empty() && kind == "fill" {
                    self.key(c, "Backspace").await?
                } else {
                    self.cmd(c, "Input.insertText", json!({"text":text}))
                        .await?;
                }
            }
            "press" => self.key(c, strfield(step, "key")?).await?,
            "click" | "hover" | "drag" | "wheel" => {
                let point = if let Some(point) = checked_click {
                    debug_assert!(kind == "click" && step["ref"].is_u64());
                    point.clone()
                } else if step["ref"].is_null() {
                    step.clone()
                } else {
                    self.target(c, step, kind).await?
                };
                let (x, y) = (num(&point, "x")?, num(&point, "y")?);
                // A click already has an absolute point. Hover is a separate
                // action, avoiding an extra compositor-synchronised mouse move.
                if kind != "click" {
                    self.mouse(c, "mouseMoved", x, y, false).await?;
                }
                if kind == "hover" {
                    return Ok(true);
                }
                if kind == "wheel" {
                    self.cmd(c,"Input.dispatchMouseEvent",json!({"type":"mouseWheel","x":x,"y":y,"deltaX":step["dx"].as_f64().unwrap_or(0.),"deltaY":num(step,"dy")?})).await?;
                    return Ok(true);
                }
                if kind == "drag" && step["ref"].is_u64() {
                    let check = self.target(c, step, kind).await?;
                    if check != point {
                        return Err("target_moved".into());
                    }
                }
                let (to_x, to_y) = if kind == "drag" {
                    (num(step, "toX")?, num(step, "toY")?)
                } else {
                    (x, y)
                };
                // Only a cross-process click pays the extra renderer hop.
                if kind == "click" && self.frame.is_some() && self.route.session != self.session {
                    windows::remote_click(self, c, x, y).await?;
                    return Ok(true);
                }
                if let Err(e) = self.mouse(c, "mousePressed", x, y, true).await {
                    if kind == "click" && self.frame.is_some() && e.to_string() == "occluded" {
                        return Err(Blocked("occluded").into());
                    }
                    return Err(e);
                }
                if kind == "drag" {
                    for k in 1..=15 {
                        let t = k as f64 / 15.;
                        self.mouse(
                            c,
                            "mouseMoved",
                            x + t * (to_x - x),
                            y + t * (to_y - y),
                            true,
                        )
                        .await
                        .map_err(after_press)?;
                    }
                }
                self.mouse(c, "mouseReleased", to_x, to_y, false)
                    .await
                    .map_err(after_press)?;
            }
            _ => return Err("unknown input".into()),
        }
        Ok(true)
    }
    // Only after Chromium has acknowledged the entire input can a missing
    // child be reported as a sent input followed by a navigation. A failed
    // press/release, an absent acknowledgement or any other observation
    // error stays on the unknown-outcome path. Never issue the input again.
    async fn after_input(&mut self, c: &mut Pipe, delay: u32, sent: bool) -> Result<V> {
        match self.observe(c, false, delay).await {
            Err(e)
                if sent
                    && self.frame.is_some()
                    && !c.has_dialog(&self.session)
                    && (e.is::<windows::Detached>() || windows::frame_changed(self, c).await) =>
            {
                self.world = None;
                Ok(json!({"reason":"navigation", "refresh":"frame"}))
            }
            other => other,
        }
    }

    // No sleep or additional round trip on the ordinary input path.
    // Only retry an explicitly blocked preflight on the same live reference.
    async fn guarded_input(
        &mut self,
        c: &mut Pipe,
        step: &V,
        delay: u32,
        point: Option<&V>,
    ) -> Result<V> {
        let point = point
            .filter(|p| step["kind"] == "click" && p["ref"].is_u64() && p["ref"] == step["ref"]);
        let initial = match self.input(c, step, point).await {
            Ok(sent) => {
                let mut out = self.after_input(c, delay, sent).await?;
                out["dispatched"] = json!(sent);
                if !sent {
                    out["alreadySet"] = json!(true);
                }
                return Ok(out);
            }
            Err(e) if e.is::<Blocked>() => e,
            Err(e) => return Err(e),
        };
        let mut cause = initial.to_string();
        let start = Instant::now();
        let limit = Duration::from_secs(1);
        let mut check_cover = Duration::from_millis(80);
        let mut blocker = V::Null;
        let mut waiting_on_modal = false;
        let mut old = self.view.clone();
        let item = step["ref"].as_u64().and_then(|target| {
            matches!(
                step["kind"].as_str(),
                Some("click" | "rightclick" | "dblclick")
            )
            .then(|| old.action_context(target))
            .flatten()
        });
        let mut sent = false;
        let mut already_set = false;
        let click_ref = step["ref"]
            .as_u64()
            .filter(|_| step["kind"] == "click" && self.controls.modifiers() == 0);
        let mut out = loop {
            // On a busy page a mutation can win the gap between every read
            // and hit test. Only join them after an explicitly blocked click.
            // The renderer never dispatches input and cannot waive new_ui.
            let recheck = click_ref.filter(|_| cause == "state_changed");
            let occluded = cause == "occluded" && step["ref"].is_u64();
            let inspect = occluded && start.elapsed() >= check_cover;
            let mut update = if recheck.is_some() {
                let mut probe = controls::Probe::new(step);
                let delay = if waiting_on_modal { 16 } else { 0 };
                self.observe_scope(c, ReadMode::Changes, delay, None, Some(&mut probe))
                    .await?
            } else if inspect {
                // Check once after a short grace period, then only on timeout.
                // Read the cover and the delta in the same renderer turn.
                check_cover = limit;
                let read = json!({"kind":"blocker","ref":step["ref"],"verify_fields":step["verify_fields"]});
                let mut probe = controls::Probe::new(&read);
                self.observe_scope(c, ReadMode::Changes, 0, None, Some(&mut probe))
                    .await?
            } else {
                self.observe_fields(c, 16, &step["verify_fields"]).await?
            };
            if update["reason"].is_string() && !self.permits_remount(step, &update) {
                break update;
            }
            if step["fresh_trigger"] == true && old.rev != self.view.rev {
                update["reason"] = json!("state_changed");
                break update;
            }
            if let Some(expected) = &item
                && !expected.matches(&self.view)
            {
                update["reason"] = json!("state_changed");
                break update;
            }
            let timeout = start.elapsed() >= limit;
            if timeout && occluded && !inspect {
                // One last read, never another attempted input after the limit.
                continue;
            }
            let modal = inspect
                && update["answer"]["modal"] == true
                && update["answer"]["controls"][0].is_object();
            if timeout || modal {
                if inspect {
                    blocker = update["answer"].take();
                } else if waiting_on_modal && update["answer"]["modal"] == true {
                    blocker = update["answer"]["blocker"].take();
                    cause = "occluded".to_owned();
                }
                update["reason"] = json!(cause);
                break update;
            }
            let checked_click = if let Some(reference) = recheck {
                let point = update["answer"].take();
                waiting_on_modal = false;
                if let Some(error) = point["error"].as_str() {
                    if point["modal"] == true {
                        let hint = &point["blocker"];
                        if hint["modal"] == true && hint["controls"][0].is_null() {
                            // A covered target can be behind a transient progress
                            // dialog. Stay on the stricter same-turn recheck path
                            // until all dialogs are gone, the UI changes or time runs out.
                            waiting_on_modal = true;
                            continue;
                        }
                        blocker = hint.clone();
                        update["reason"] = json!(error);
                        break update;
                    }
                    // A loading mask may vanish or reveal a different control.
                    // Stay inside the original one-second preflight budget.
                    if matches!(error, "occluded" | "target_moving" | "state_changed") {
                        cause = error.to_owned();
                        continue;
                    }
                    update["reason"] = json!(error);
                    break update;
                }
                let original = old.positions.get(&reference).map(|&i| &old.rows[i]);
                let live = self
                    .view
                    .positions
                    .get(&reference)
                    .map(|&i| &self.view.rows[i]);
                if original.is_none()
                    || live != original
                    || old.doc != self.view.doc
                    || point.is_null()
                    || c.has_dialog(&self.session)
                {
                    update["reason"] = json!("state_changed");
                    break update;
                }
                Some(point)
            } else {
                None
            };
            match self.input(c, step, checked_click.as_ref()).await {
                Ok(did_send) => {
                    sent = did_send;
                    already_set = !sent;
                    break self.after_input(c, delay, sent).await?;
                }
                Err(e) if e.is::<Blocked>() => cause = e.to_string(),
                Err(e)
                    if matches!(
                        e.to_string().as_str(),
                        "stale_ref" | "disabled" | "not_editable" | "not_checkable" | "focus_lost"
                    ) =>
                {
                    update["reason"] = json!(e.to_string());
                    break update;
                }
                Err(e) => return Err(e),
            }
        };
        if old.doc == self.view.doc && old.rev != self.view.rev && !out["refresh"].is_string() {
            // Include all intermediate removals (e.g. a loading veil) and
            // the final action in one coherent delta relative to the caller.
            let mut delta = old.update(self.view.rows.clone(), ReadMode::Changes, false);
            delta["revision"] = json!(self.view.rev);
            if out["reason"].is_string() {
                delta["reason"] = out["reason"].take();
            }
            if out["unconfirmed"].is_u64() {
                delta["unconfirmed"] = out["unconfirmed"].take();
            }
            out = delta;
        }
        if blocker.is_object() {
            out["blocker"] = blocker;
        }
        out["dispatched"] = json!(sent);
        if already_set {
            out["alreadySet"] = json!(true);
        }
        Ok(out)
    }
    async fn request(&mut self, c: &mut Pipe, q: &V, point: Option<&V>) -> Result<V> {
        match strfield(q, "op")? {
            "query" => controls::query(self, c, &q["step"]).await,
            "resize" => {
                if self.frame.is_some() {
                    return Err("switch to frame main before resizing".into());
                }
                if self.controls.has_held_input() {
                    return Err("release held keys and buttons before resizing".into());
                }
                let size = controls::resize(&q["width"], &q["height"])?;
                self.set_viewport(c, &size).await?;
                controls::query(self, c, &size).await
            }
            "back" | "forward" | "reload" | "url" | "title" | "downloads" => {
                workflow::request(self, c, q).await
            }
            "navigate" => {
                let url = strfield(q, "url")?;
                if ![
                    "http://",
                    "https://",
                    "file://",
                    "data:text/html",
                    "about:blank",
                ]
                .iter()
                .any(|p| url.starts_with(p))
                {
                    return Err("invalid URL".into());
                }
                let before = c.generation(&self.session);
                let nav = self.cmd(c, "Page.navigate", json!({"url":url})).await?;
                if nav["errorText"].is_string() {
                    return Err(nav["errorText"].to_string().into());
                }
                // Same-document transitions have no loader. The portable
                // backend completes its own page.goto before replying.
                if let Some(loader) = nav["loaderId"].as_str() {
                    self.world = None;
                    c.ready(
                        &self.session,
                        strfield(&nav, "frameId")?,
                        before,
                        pipe::Load::Navigate {
                            loader,
                            dom: q["dom"] == true,
                        },
                    )
                    .await?;
                }
                Ok(json!({}))
            }
            #[cfg(feature = "diagnostics")]
            "diagnostic" => self.eval(c, strfield(q, "expression")?, false).await,
            "observe" => {
                if let Some(reference) = q["aim"].as_u64() {
                    return self.observe_click(c, reference, &V::Null).await;
                }
                if q["verify_fields"].is_array() {
                    return self.observe_fields(c, 0, &q["verify_fields"]).await;
                }
                let wait = q["wait"].as_u64().unwrap_or(0).min(100) as u32;
                self.observe_scope(
                    c,
                    if q["full"] == true && q["brief"] == true {
                        ReadMode::Brief
                    } else {
                        ReadMode::requested(q["full"] == true)
                    },
                    wait,
                    q["viewport"].as_bool(),
                    None,
                )
                .await
            }
            "capture" => {
                let mut args = json!({"format":"png","captureBeyondViewport":false});
                if q["ref"].is_u64() {
                    args["clip"] = self.target(c, q, "rect").await?;
                    args["captureBeyondViewport"] = json!(true);
                } else if q["clip"].is_object() {
                    args["clip"] = if self.frame.is_none() {
                        workflow::clip(self, c, &q["clip"]).await?
                    } else {
                        q["clip"].clone()
                    }
                }
                if self.frame.is_some() && args["clip"].is_object() {
                    let clip = &mut args["clip"];
                    if !q["ref"].is_null() {
                        let origin = self.eval(c, "[scrollX,scrollY]", true).await?;
                        for (i, name) in ["x", "y"].iter().enumerate() {
                            clip[*name] =
                                json!(num(clip, name)? - origin[i].as_f64().unwrap_or(0.));
                        }
                    }
                    clip.as_object_mut().unwrap().remove("viewport");
                    windows::translate(self, c, clip).await?;
                }
                self.cmd(c, "Page.captureScreenshot", args).await
            }
            "input" => {
                let step = &q["step"];
                let aim;
                let point = if q["prepared"] != true || step["verify_fields"].is_array() {
                    let mut before = if let Some(reference) = agent::plan::click(self, step) {
                        self.observe_click(c, reference, &step["verify_fields"])
                            .await?
                    } else {
                        self.observe_fields(c, 0, &step["verify_fields"]).await?
                    };
                    if !before["reason"].is_null()
                        || before["revision"] != q["revision"]
                        || before["document"] != q["document"]
                    {
                        before["dispatched"] = json!(false);
                        return Ok(before);
                    }
                    aim = before["answer"].take();
                    aim.is_object().then_some(&aim)
                } else {
                    point
                };
                let kind = strfield(step, "kind")?;
                let delay = match kind {
                    "wheel" | "drag" => WAIT_FOR_SCROLL,
                    "click" | "hover" => 6,
                    _ => 2,
                };
                // Input.insertText can acknowledge a date/time fill without
                // changing the field. Route these through native validation,
                // including the individual fills expanded from a form.
                let temporal_fill = kind == "fill"
                    && step["ref"]
                        .as_u64()
                        .and_then(|id| self.view.positions.get(&id))
                        .is_some_and(|&i| self.view.rows[i]["inputType"].is_string());
                if !temporal_fill && !matches!(kind, "select" | "date" | "choose" | "set") {
                    return self.guarded_input(c, step, delay, point).await;
                }
                if self.frame.is_some() {
                    let mut point = self.target(c, step, "preflight").await?;
                    windows::translate(self, c, &mut point).await?;
                }
                let issue;
                let mut native_edit = false;
                let mut sent = true;
                let mut limits = V::Null;
                {
                    let allow_check = self.frame.is_none()
                        && !self.controls.has_held_input()
                        && kind != "choose"
                        && !step["verify_fields"].is_array()
                        && !self.view.viewport
                        && self.view.brief.is_none()
                        && self.view.folded.is_empty();
                    // Only a clean main-document preflight may consume a no-op
                    // mutation. A nonempty patch returns here before any edit.
                    let request = if allow_check {
                        format!("surface.edit({step},{})", c.next_ref.unwrap_or(0))
                    } else {
                        format!("surface.edit({step})")
                    };
                    let mut prepared = self.eval(c, &request, true).await?;
                    let mode = prepared["mode"].take();
                    if mode == "ready" || mode == "calendar" {
                        native_edit = mode == "ready" && kind != "choose";
                        if native_edit {
                            issue = prepared["issue"].take();
                            if issue == "value_out_of_range" {
                                limits = prepared["limits"].take();
                            }
                        } else {
                            let mut action = step.clone();
                            action["kind"] = json!(if kind == "choose" { "fill" } else { "click" });
                            self.input(c, &action, None).await?;
                            issue = self
                                .eval(c, &format!("surface.semantic({step})"), true)
                                .await?;
                        }
                        // Native field validation can fail before any edit.
                        // Calendar and autocomplete already clicked or filled.
                        if native_edit
                            && matches!(
                                issue.as_str(),
                                Some(
                                    "unsupported_control"
                                        | "value_out_of_range"
                                        | "invalid_number"
                                        | "no_match"
                                        | "ambiguous"
                                        | "occluded"
                                        | "stale_ref"
                                )
                            )
                        {
                            sent = false;
                        }
                    } else if prepared["patch"].is_object() {
                        let mut before =
                            self.apply(c, prepared["patch"].take(), ReadMode::Changes, false)?;
                        if before["reason"].is_null() {
                            before["reason"] = json!("state_changed");
                        }
                        before["dispatched"] = json!(false);
                        return Ok(before);
                    } else {
                        sent = false;
                        issue = mode;
                    }
                }
                let mut out = if native_edit && issue.is_null() {
                    let mut checked = self.observe_fields(c, delay, &json!([step["ref"]])).await?;
                    checked["edited"] = step["ref"].clone();
                    checked
                } else if kind == "select"
                    && matches!(issue.as_str(), Some("no_match" | "ambiguous"))
                {
                    // A name may look like an internal value. Offer only the
                    // current visible labels, never guess or retry the input.
                    let read = json!({"kind":"options","ref":step["ref"],"from":0,"contains":"","preview":true});
                    controls::query(self, c, &read).await?
                } else {
                    self.observe(c, false, delay).await?
                };
                if issue == "value_unconfirmed" || (native_edit && issue == "new_ui") {
                    out["unconfirmed"] = step["ref"].clone();
                }
                if issue.is_string()
                    && (out["reason"].is_null()
                        || (issue == "value_unconfirmed"
                            && out["reason"] == "new_ui"
                            && out["menu_change"] == step["ref"]))
                {
                    out["reason"] = issue
                }
                if !sent && limits.is_object() && out["reason"] == "value_out_of_range" {
                    out["limits"] = limits;
                }
                out["dispatched"] = json!(sent);
                Ok(out)
            }
            _ => Err("unknown operation".into()),
        }
    }
}
// Only the agent's immediately preceding preflight can supply a checked
// point. A raw protocol request cannot supply or cache its own hit test.
async fn dispatch(
    c: &mut Pipe,
    tabs: &mut HashMap<u64, Tab>,
    q: &V,
    point: Option<&V>,
) -> Result<V> {
    let key = q["tab"].as_u64().unwrap_or(0);
    let op = strfield(q, "op")?;
    if op == "version" {
        return c.send("", "Browser.getVersion", json!({})).await;
    }
    if op == "open" {
        if tabs.contains_key(&key) {
            return Err("duplicate tab".into());
        }
        let mut params = json!({"url":"about:blank"});
        let context = if c.workflow.persistent() {
            String::new()
        } else {
            let ctx = c
                .send(
                    "",
                    "Target.createBrowserContext",
                    json!({"disposeOnDetach":true}),
                )
                .await?;
            params["browserContextId"] = ctx["browserContextId"].clone();
            let id = strfield(&ctx, "browserContextId")?.to_owned();
            c.starting_context = Some(id.clone());
            id
        };
        let (_, target) = tokio::try_join!(
            workflow::setup(c, &context),
            c.send("", "Target.createTarget", params)
        )?;
        let attach = c
            .send(
                "",
                "Target.attachToTarget",
                json!({"targetId":target["targetId"],"flatten":true}),
            )
            .await?;
        let mut tab = Tab {
            target_id: strfield(&target, "targetId")?.to_owned(),
            session: strfield(&attach, "sessionId")?.to_owned(),
            context,
            ..Tab::default()
        };
        tab.setup(c, q, q["offline"] == true).await?;
        if q["implicitBlank"] == true && std::env::var_os("BROWSER_PORTABLE_ENGINE").is_none() {
            // Before setup Chromium may still report an uncommitted placeholder
            // with an empty URL and a different entry ID.
            let history = c
                .send(&tab.session, "Page.getNavigationHistory", json!({}))
                .await?;
            if history["currentIndex"] == 0 && history["entries"][0]["url"] == "about:blank" {
                tab.startup_entry = history["entries"][0]["id"].as_i64();
            }
        }
        tabs.insert(key, tab);
        c.starting_context = None;
        return Ok(json!({}));
    }
    if op == "dispose" {
        let t = tabs.remove(&key).ok_or("tab not found")?;
        c.clear_dialog(&t.session);
        if t.context.is_empty() {
            return c
                .send("", "Target.closeTarget", json!({"targetId":t.target_id}))
                .await;
        }
        c.send(
            "",
            "Target.disposeBrowserContext",
            json!({"browserContextId":t.context}),
        )
        .await?;
        return Ok(json!({}));
    }
    let tab = tabs.get_mut(&key).ok_or("tab not found")?;
    let r = if op == "dialog" {
        let accept = q["accept"].as_bool().ok_or("explicit accept required")?;
        if !c.has_dialog(&tab.session) {
            return Err("no pending dialog".into());
        }
        tab.cmd(
            c,
            "Page.handleJavaScriptDialog",
            json!({"accept":accept,"promptText":q["text"].as_str().unwrap_or("")}),
        )
        .await?;
        // The close event clears the answered dialog. A second dialog may
        // already have opened in its handler, even with identical text.
        if c.has_dialog(&tab.session) {
            Err("dialog".into())
        } else {
            tab.observe_scope(c, ReadMode::Reconcile, 0, None, None)
                .await
        }
    } else if c.has_dialog(&tab.session) {
        Err("dialog".into())
    } else {
        tab.request(c, q, point).await
    };
    if let Some(d) = c.dialog(&tab.session) {
        let v = &tab.view;
        return Ok(
            json!({"reason":"dialog","dialog":d,"from":v.rev,"revision":v.rev,"document":v.doc,"dispatched":null}),
        );
    }
    r
}
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    tokio::task::LocalSet::new().run_until(run()).await
}
async fn run() -> Result<()> {
    let arg = std::env::args()
        .nth(1)
        .ok_or("supply browser executable or --agent")?;
    if matches!(arg.as_str(), "--version" | "-V") {
        println!("Que {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    if matches!(arg.as_str(), "--help" | "-h") {
        println!(
            "Que {} — browser automation for agents",
            env!("CARGO_PKG_VERSION")
        );
        println!(
            "Usage: CHROMIUM_PATH=/path/to/chrome-headless-shell que --agent [--offline] [--strict] [--script FILE | --workers N]"
        );
        println!("Run que --agent --help for commands.");
        return Ok(());
    }
    if arg == "--agent" {
        return agent::cli().await;
    }
    let mut pipe = Pipe::spawn(&arg)?;
    let mut tabs = HashMap::new();
    #[cfg(feature = "diagnostics")]
    let mut agents = HashMap::<u64, agent::Agent>::new();
    for line in io::stdin().lock().lines() {
        let q: V = serde_json::from_str(&line?)?;
        if q["op"] == "close" {
            break;
        }
        let start = Instant::now();
        let result = timeout(Duration::from_secs(15), async {
            #[cfg(feature = "diagnostics")]
            {
                let key = q["tab"].as_u64().unwrap_or(0);
                if q["op"] == "dispose" {
                    agents.remove(&key);
                }
                if q["op"] == "agent" {
                    let agent = agents.entry(key).or_default();
                    agent.benchmark = q["benchmark"] == true;
                    agent.budget = q["budget"].as_u64().unwrap_or(40) as usize;
                    agent.clip = q["clip"].clone();
                    return agent
                        .run(&mut pipe, &mut tabs, key, strfield(&q, "script")?)
                        .await;
                }
            }
            dispatch(&mut pipe, &mut tabs, &q, None).await
        })
        .await;
        let stop = result.is_err();
        let mut msg = match result {
            Ok(Ok(v)) => json!({"result":v}),
            Ok(Err(e)) => json!({"error":e.to_string()}),
            Err(_) => json!({"error":"driver_timeout"}),
        };
        msg["ms"] = json!(start.elapsed().as_secs_f64() * 1000.);
        println!("{msg}");
        io::stdout().flush()?;
        if stop {
            break;
        }
    }
    pipe.close().await;
    Ok(())
}
