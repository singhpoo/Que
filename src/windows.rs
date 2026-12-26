//! Standalone context switches. Never carry an unexecuted batch into a new document.
use super::*;
use std::collections::BTreeMap;

// Breadth first keeps existing direct-child numbers stable. Index zero is main.
fn hierarchy(tree: &V) -> Vec<(&V, usize)> {
    let mut nodes = vec![(tree, 0)];
    let mut i = 0;
    while i < nodes.len() {
        if let Some(children) = nodes[i].0["childFrames"].as_array() {
            nodes.extend(children.iter().map(|child| (child, i)));
        }
        i += 1;
    }
    nodes
}

// A target may have its own local subtree. Route DOM commands to the
// same renderer as pointer input. Screenshots use full page coordinates.
#[derive(Clone, Default, PartialEq)]
pub(super) struct Route {
    pub session: String,
    // From the immediate owner to the top page, (frame ID, parent session).
    pub owners: Vec<(String, String)>,
}
impl Route {
    fn child(&self, id: &str, session: String) -> Self {
        let mut owners = Vec::with_capacity(self.owners.len() + 1);
        owners.push((id.to_owned(), self.session.clone()));
        owners.extend_from_slice(&self.owners);
        Self { session, owners }
    }
}
struct Entry {
    id: String,
    route: Route,
    parent: usize,
    frame: V,
}

#[derive(Debug)]
pub(super) struct Detached;
impl std::fmt::Display for Detached {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("frame detached, switch to frame main")
    }
}
impl std::error::Error for Detached {}

pub(super) fn frame<'a>(tree: &'a V, selected: Option<&str>) -> Result<&'a V> {
    if !tree["frame"]["id"].is_string() {
        return Err("frame tree unavailable".into());
    }
    let Some(selected) = selected else {
        return Ok(&tree["frame"]);
    };
    hierarchy(tree)
        .into_iter()
        .find(|(n, _)| n["frame"]["id"] == selected)
        .map(|(n, _)| &n["frame"])
        .ok_or(Detached.into())
}

// A child renderer can disappear while its parent stays live. Confirm
// loss of the previously verified route or replacement of its loader.
// An arbitrary protocol error or loss of the browser is insufficient.
pub(super) async fn frame_changed(tab: &Tab, c: &Pipe) -> bool {
    let Some(id) = tab.frame.as_deref() else {
        return false;
    };
    let session = &tab.route.session;
    if session.is_empty() || tab.loader.is_empty() || !c.owns_live_session(&tab.session) {
        return false;
    }
    if c.owns_live_session(session)
        && let Ok(tree) = c.send(session, "Page.getFrameTree", json!({})).await
    {
        return match frame(&tree["frameTree"], Some(id)) {
            Ok(f) => f["loaderId"]
                .as_str()
                .is_some_and(|loader| !loader.is_empty() && loader != tab.loader),
            Err(e) => e.is::<Detached>(),
        };
    }
    // A detached OOPIF session can cancel its pending reads. Verify the
    // owning page independently before reporting the frame transition.
    session != &tab.session
        && !c.owns_live_session(session)
        && c.send(&tab.session, "Page.getFrameTree", json!({}))
            .await
            .is_ok_and(|t| t["frameTree"]["frame"]["id"] == tab.target_id)
}

// A resolved iframe element belongs to a single pointer operation. Never
// reuse geometry or take an old handle as proof of the current owner.
struct Owner {
    backend: u64,
    object: String,
}

async fn backend(c: &Pipe, session: &str, frame: &str) -> Result<u64> {
    let node = c
        .send(session, "DOM.getFrameOwner", json!({"frameId":frame}))
        .await?;
    node["backendNodeId"]
        .as_u64()
        .ok_or("missing frame owner".into())
}
impl Owner {
    async fn resolve(c: &Pipe, session: &str, frame: &str) -> Result<Self> {
        let backend = backend(c, session, frame).await?;
        let remote = c
            .send(session, "DOM.resolveNode", json!({"backendNodeId":backend}))
            .await?;
        let object = strfield(&remote["object"], "objectId")?.to_owned();
        Ok(Self { backend, object })
    }
}

struct Pointer<'a> {
    tab: &'a Tab,
    owners: Vec<Owner>,
}
impl<'a> Pointer<'a> {
    fn new(tab: &'a Tab) -> Self {
        Self {
            tab,
            owners: Vec::with_capacity(tab.route.owners.len()),
        }
    }
    async fn release(self, c: &Pipe) -> Result<()> {
        let mut status = Ok(());
        for ((_, session), owner) in self.tab.route.owners.iter().zip(self.owners) {
            if c.owns_live_session(session) {
                let released = c
                    .send(
                        session,
                        "Runtime.releaseObject",
                        json!({"objectId":owner.object}),
                    )
                    .await;
                status = status.and(released.map(|_| ()));
            }
        }
        status
    }

    async fn translate(&mut self, c: &Pipe, args: &mut V) -> Result<Option<V>> {
        let route = &self.tab.route;
        if self.tab.frame.is_some() && route.owners.is_empty() {
            return Err("missing frame route".into());
        }
        // Keep renderer-relative coordinates at the first process boundary.
        // All remaining owners still need independent visibility checks.
        let mut local = None;
        for (i, (id, session)) in route.owners.iter().enumerate() {
            if local.is_none() && *session != route.session && args["type"].is_string() {
                local = Some(args.clone());
            }
            let root = i + 1 == route.owners.len();
            let pos = if let Some(owner) = self.owners.get(i) {
                // Both reads must finish before mouse-up. A remounted owner,
                // cover or a failed lookup prevents dispatch.
                let (current, hit) = tokio::join!(
                    backend(c, session, id),
                    geometry(session, c, args, &owner.object, root)
                );
                if current? != owner.backend {
                    return Err("stale frame owner".into());
                }
                hit?
            } else {
                self.owners.push(Owner::resolve(c, session, id).await?);
                geometry(session, c, args, &self.owners[i].object, root).await?
            };
            project(args, &pos)?;
        }
        Ok(local)
    }

    async fn dispatch(&mut self, c: &Pipe, mut args: V) -> Result<()> {
        let local = self.translate(c, &mut args).await?;
        let (session, event) = match local {
            Some(local) => (&self.tab.route.session, local),
            None => (&self.tab.session, args),
        };
        c.send(session, "Input.dispatchMouseEvent", event).await?;
        Ok(())
    }
}

pub(super) async fn translate(tab: &Tab, c: &Pipe, args: &mut V) -> Result<Option<V>> {
    let mut pointer = Pointer::new(tab);
    let result = pointer.translate(c, args).await;
    pointer.release(c).await?;
    result
}

pub(super) async fn remote_click(tab: &Tab, c: &Pipe, x: f64, y: f64) -> Result<()> {
    let mut pointer = Pointer::new(tab);
    let result = match pointer
        .dispatch(c, Tab::mouse_event("mousePressed", x, y, true))
        .await
    {
        Ok(()) => pointer
            .dispatch(c, Tab::mouse_event("mouseReleased", x, y, false))
            .await
            .map_err(after_press),
        Err(e) if e.to_string() == "occluded" => Err(Blocked("occluded").into()),
        Err(e) => Err(e),
    };
    // A click can remove its own renderer. Cleanup cannot undo a completed
    // input or change a partial one into a safe retry.
    let _ = pointer.release(c).await;
    result
}

async fn geometry(s: &str, c: &Pipe, args: &V, obj: &str, root: bool) -> Result<V> {
    c.send(s,"Runtime.callFunctionOn",json!({"objectId":obj,
        "functionDeclaration":r#"function(x,y,clip,root) {
            if(!this.isConnected)return null;
            const r=this.getBoundingClientRect();
            if (!this.offsetWidth || !this.offsetHeight || !r.width || !r.height) return null;
            // A bounding box is only an invertible coordinate map for positive,
            // axis-aligned scales and translations. Reject other transforms.
            for(let e=this;e;e=e.parentElement||e.getRootNode().host){
              const style=getComputedStyle(e)
              if(!clip&&(style.opacity==='0'||e.inert||e.getAttribute('aria-hidden')==='true'))return null
              if(style.perspective!=='none'||style.rotate!=='none'||
                 (style.scale!=='none'&&style.scale.split(' ').some(n=>parseFloat(n)<=0)))return null
              if(style.transform!=='none'){
                const m=new DOMMatrixReadOnly(style.transform)
                if(!m.is2D||m.b||m.c||m.a<=0||m.d<=0)return null
              }
            }
            const sx=r.width/this.offsetWidth, sy=r.height/this.offsetHeight;
            const style=getComputedStyle(this)
            const left=r.left+(this.clientLeft+parseFloat(style.paddingLeft))*sx
            const top=r.top+(this.clientTop+parseFloat(style.paddingTop))*sy
            const px=left+x*sx,py=top+y*sy
            if(clip)return [px+(root?scrollX:0),py+(root?scrollY:0),sx,sy]
            if(x<0||y<0||x>=this.clientWidth||y>=this.clientHeight)return null
            for(let e=this;e;e=e.getRootNode().host){
              if(e.getRootNode().elementFromPoint(px,py)!==e)return null
            }
            return [px,py]
        }"#,
        "arguments":[{"value":args["x"]},{"value":args["y"]},{"value":args["width"].is_number()},{"value":root}],
        "returnByValue":true})).await
}

fn project(args: &mut V, pos: &V) -> Result<()> {
    for (i, key) in ["x", "y"].iter().enumerate() {
        args[*key] = json!(pos["result"]["value"][i].as_f64().ok_or("occluded")?);
        let size = ["width", "height"][i];
        if args[size].is_number() {
            args[size] =
                json!(num(args, size)? * pos["result"]["value"][i + 2].as_f64().ok_or("occluded")?);
        }
    }
    Ok(())
}

// Read-only discovery for one verified remote frame. Each new session must
// finish its own setup, including offline emulation, before reading the tree.
async fn remote_tree(
    c: &Pipe,
    id: &str,
    cached: Option<&String>,
    offline: bool,
) -> Result<(String, V)> {
    let sid = if let Some(s) = cached {
        s.clone()
    } else {
        let a = c
            .send(
                "",
                "Target.attachToTarget",
                json!({"targetId":id,"flatten":true}),
            )
            .await?;
        strfield(&a, "sessionId")?.to_owned()
    };
    let outcome: Result<V> = async {
        if cached.is_none() {
            c.send(&sid, "Runtime.enable", json!({})).await?;
            if offline {
                c.send(&sid, "Network.enable", json!({})).await?;
                c.send(&sid,"Network.emulateNetworkConditions",
                    json!({"offline":true,"latency":0,"downloadThroughput":-1,"uploadThroughput":-1})).await?;
            }
        }
        let mut tree = c.send(&sid, "Page.getFrameTree", json!({})).await?;
        let node = tree["frameTree"].take();
        if node["frame"]["id"] != id || !c.owns_live_session(&sid) {
            return Err("frame changed, list frames again".into());
        }
        Ok(node)
    }.await;
    if outcome.is_err() && c.owns_live_session(&sid) {
        let _ = c
            .send("", "Target.detachFromTarget", json!({"sessionId":sid}))
            .await;
    }
    Ok((sid, outcome?))
}

#[derive(Default)]
pub(super) struct Manager {
    pub active: Option<u64>,
    pub offline: bool,
    targets: BTreeMap<u64, String>,
    next: u64,
    frames: Vec<Entry>,
    sessions: HashMap<(u64, String), String>,
    saved: HashMap<(u64, Option<String>), Tab>,
}
// Returning to a known context yields just its changes. A document
// replacement invalidates the saved references and requires a fresh view.
async fn activate(tab: &mut Tab, c: &mut Pipe) -> Result<V> {
    let mut view = tab
        .read(c, !tab.view.initialized || tab.view.needs_full)
        .await?;
    if view["refresh"].is_string() {
        view = tab.read(c, true).await?;
    }
    if let Some(mut original) = tab.preview_base.take()
        && view["nodes"].is_null()
        && original.doc == tab.view.doc
    {
        // Previews did not change the caller's active frame. Rebase the
        // main document on its last delivered snapshot when they switch.
        let mut combined = original.update(tab.view.rows.clone(), ReadMode::Changes, false);
        combined["revision"] = json!(tab.view.rev);
        combined["reason"] = view["reason"].take();
        if view["viewport"] == true {
            combined["viewport"] = json!(true);
        }
        view = combined;
    }
    Ok(view)
}
impl Manager {
    // While a child is selected, watch for a new top-level panel or sibling
    // frame before allowing the next input. Do not consume the main view.
    pub(super) async fn preview_main(&mut self, c: &mut Pipe, key: u64, after: bool) -> Result<V> {
        let Some(main) = self.saved.get_mut(&(key, None)) else {
            return Ok(V::Null);
        };
        if !main.view.initialized {
            return Ok(V::Null);
        }
        let floor = c.next_ref.unwrap_or(0);
        let expr = if after {
            format!("surface.afterFrame({floor})")
        } else {
            format!("surface.take(false,0,null,{floor})")
        };
        let packet = main.eval(c, &expr, true).await?;
        if packet.is_null() {
            return Ok(V::Null);
        }
        if main.preview_base.is_none() {
            main.preview_base = Some(main.view.clone());
        }
        main.apply(c, packet, ReadMode::Changes, false)
    }

    // Only read siblings of a verified parent. Drain every in-flight read on
    // error so successful attachments can be reused on the next listing.
    async fn siblings(&mut self, pipe: &Pipe, key: u64, ids: &[&str]) -> Result<Vec<(String, V)>> {
        let mut trees = Vec::with_capacity(ids.len());
        for group in ids.chunks(8) {
            let read = async |i: usize| {
                let id = *group.get(i)?;
                let cache_key = (key, id.to_owned());
                let result =
                    remote_tree(pipe, id, self.sessions.get(&cache_key), self.offline).await;
                Some((cache_key, result))
            };
            // A fixed bound per worker limits pressure on the shared CDP
            // writer. Missing slots complete without issuing a request.
            let (a, b, c, d, e, f, g, h) = tokio::join!(
                read(0),
                read(1),
                read(2),
                read(3),
                read(4),
                read(5),
                read(6),
                read(7)
            );
            let mut failure = None;
            for (cache_key, result) in [a, b, c, d, e, f, g, h].into_iter().flatten() {
                match result {
                    Ok((sid, node)) => {
                        self.sessions.insert(cache_key, sid.clone());
                        trees.push((sid, node));
                    }
                    Err(error) => {
                        self.sessions.remove(&cache_key);
                        failure.get_or_insert(error);
                    }
                }
            }
            if let Some(error) = failure {
                return Err(error);
            }
        }
        Ok(trees)
    }

    async fn discover(&mut self, c: &Pipe, tab: &Tab, key: u64) -> Result<Vec<Entry>> {
        let (mut root, targets) = tokio::try_join!(
            c.send(&tab.session, "Page.getFrameTree", json!({})),
            c.send("", "Target.getTargets", json!({}))
        )?;
        let mut remote = HashMap::<&str, Vec<&str>>::new();
        let mut live = HashSet::new();
        for t in targets["targetInfos"]
            .as_array()
            .ok_or("missing target list")?
            .iter()
            .filter(|v| v["type"] == "iframe")
        {
            if let (Some(parent), Some(id)) = (t["parentFrameId"].as_str(), t["targetId"].as_str())
            {
                remote.entry(parent).or_default().push(id);
                live.insert(id);
            }
        }
        // Only follow target edges from this page's verified frame tree.
        self.sessions.retain(|(tab_id, id), sid| {
            *tab_id != key || (c.owns_live_session(sid) && live.contains(id.as_str()))
        });
        let mut result = Vec::new();
        let mut seen = HashSet::from([strfield(&root["frameTree"]["frame"], "id")?.to_owned()]);
        let mut queue = std::collections::VecDeque::from([(
            root["frameTree"].take(),
            0,
            Route {
                session: tab.session.clone(),
                owners: vec![],
            },
        )]);
        while let Some((mut node, parent, route)) = queue.pop_front() {
            let id = strfield(&node["frame"], "id")?.to_owned();
            let index = result.len();
            if let Some(children) = node["childFrames"].as_array_mut() {
                for child in children.drain(..) {
                    let child_id = strfield(&child["frame"], "id")?;
                    if seen.insert(child_id.to_owned()) {
                        let child_route = route.child(child_id, route.session.clone());
                        queue.push_back((child, index, child_route));
                    }
                }
            }
            // Preserve breadth-first numbering, independent of reply order.
            if let Some(mut ids) = remote.remove(id.as_str()) {
                ids.retain(|&child| seen.insert(child.to_owned()));
                let trees = self.siblings(c, key, &ids).await?;
                for (child_id, (sid, tree)) in ids.into_iter().zip(trees) {
                    queue.push_back((tree, index, route.child(child_id, sid)));
                }
            }
            result.push(Entry {
                id,
                route,
                parent,
                frame: node["frame"].take(),
            });
        }
        // A previously visited sibling may have detached during another
        // read. Never publish a mixed list with a known-invalid route.
        if result
            .iter()
            .any(|e| !c.owns_live_session(&e.route.session))
        {
            return Err("frame changed, list frames again".into());
        }
        Ok(result.into_iter().skip(1).collect())
    }
    // Limit discovery to tabs we created and their popup descendants.
    async fn list(&mut self, c: &mut Pipe) -> Result<V> {
        let live = c.send("", "Target.getTargets", json!({})).await?;
        let info = live["targetInfos"].as_array().ok_or("no targets")?;
        for item in info {
            if item["type"] != "page"
                || !self.targets.values().any(|id| item["openerId"] == *id)
                || self.targets.values().any(|id| item["targetId"] == *id)
            {
                continue;
            }
            self.next += 1;
            self.targets
                .insert(self.next, strfield(item, "targetId")?.to_owned());
        }
        let mut rows = vec![];
        self.targets.retain(|key,t|{
            if let Some(row)=info.iter().find(|r|r["targetId"]==*t){
                rows.push(json!({"tab":key,"active":self.active==Some(*key),"title":row["title"],"url":row["url"]}));
                true
            }else{false}
        });
        Ok(json!(rows))
    }

    pub(super) async fn run(
        &mut self,
        c: &mut Pipe,
        tabs: &mut HashMap<u64, Tab>,
        key: u64,
        s: &V,
    ) -> Result<(String, V)> {
        let k = strfield(s, "kind")?;
        if self.active.is_none() {
            self.targets.insert(key, tabs[&key].target_id.clone());
            self.next = key;
            self.active = Some(key);
        }
        if k == "resize" {
            // A responsive reflow can replace owners and reorder frames.
            // Never carry an old numeric selection into the new layout.
            self.frames.clear();
            let request = json!({"op":"resize","tab":key,"width":s["width"],"height":s["height"]});
            let change = dispatch(c, tabs, &request, None).await?;
            return Ok((String::new(), change));
        }
        if matches!(k, "frames" | "frame") {
            let tab = tabs.get_mut(&key).ok_or("unknown tab")?;
            if k == "frames" {
                // Failed rediscovery invalidates the previous numeric list.
                self.frames.clear();
                self.frames = self.discover(c, tab, key).await?;
                let mut rows = vec![];
                for (index, entry) in self.frames.iter().enumerate() {
                    let f = &entry.frame;
                    let parent = entry.parent;
                    // Keep the unfiltered index so frame N always selects the
                    // original CDP frame, even when its ancestors are omitted.
                    if s["suffix"].as_str().is_some_and(|suffix| {
                        !f["url"].as_str().is_some_and(|url| url.ends_with(suffix))
                    }) {
                        continue;
                    }
                    rows.push(json!({"frame":index+1,"parent":parent,"name":f["name"],"url":f["url"],"active":tab.frame.as_deref()==f["id"].as_str()}));
                }
                self.saved.retain(|(id, name), _| {
                    *id != key
                        || name
                            .as_ref()
                            .is_none_or(|n| self.frames.iter().any(|e| &e.id == n))
                });
                return Ok((format!("FRAMES {}", json!(rows)), V::Null));
            }
            let (selected, route) = if s["index"] == "main" {
                (None, Route::default())
            } else {
                let n = s["index"].as_u64().ok_or("use frame N or frame main")?;
                let e = self
                    .frames
                    .get(n.wrapping_sub(1) as usize)
                    .ok_or("list frames first")?;
                (Some(e.id.clone()), e.route.clone())
            };
            // Construct the replacement view separately so a detached or remote
            // frame cannot leave the caller stranded in a broken world.
            if selected == tab.frame && route == tab.route {
                return Ok((format!("FRAME {}", s["index"]), activate(tab, c).await?));
            }
            let mut next = self
                .saved
                .remove(&(key, selected.clone()))
                .unwrap_or_else(|| Tab {
                    session: tab.session.clone(),
                    frame: selected,
                    ..Default::default()
                });
            if next.route != route {
                next.world = None;
                next.loader.clear();
            }
            next.route = route;
            let view = activate(&mut next, c).await?;
            std::mem::swap(&mut tab.frame, &mut next.frame);
            std::mem::swap(&mut tab.route, &mut next.route);
            std::mem::swap(&mut tab.view, &mut next.view);
            std::mem::swap(&mut tab.world, &mut next.world);
            std::mem::swap(&mut tab.loader, &mut next.loader);
            if next.frame != tab.frame {
                self.saved.insert((key, next.frame.clone()), next);
            }
            return Ok((format!("FRAME {}", s["index"]), view));
        }
        let rows = self.list(c).await?;
        if k == "tabs" {
            return Ok((format!("TABS {rows}"), V::Null));
        }
        let context = tabs[&key].context.clone();
        let selected = match k {
            "newtab" => {
                let mut args = json!({"url":"about:blank"});
                if !context.is_empty() {
                    args["browserContextId"] = json!(context);
                }
                let target = c.send("", "Target.createTarget", args).await?;
                self.next += 1;
                self.targets
                    .insert(self.next, strfield(&target, "targetId")?.to_owned());
                self.next
            }
            "closetab" => *self
                .targets
                .keys()
                .find(|&&n| n != key)
                .ok_or("cannot close last tab, use quit")?,
            "tab" => s["index"].as_u64().ok_or("use tab N")?,
            _ => return Err("unknown context command".into()),
        };
        let target = self.targets.get(&selected).ok_or("unknown tab")?;
        if let std::collections::hash_map::Entry::Vacant(entry) = tabs.entry(selected) {
            let a = c
                .send(
                    "",
                    "Target.attachToTarget",
                    json!({"targetId":target,"flatten":true}),
                )
                .await?;
            let tab = Tab {
                session: strfield(&a, "sessionId")?.to_owned(),
                target_id: target.clone(),
                context,
                ..Default::default()
            };

            tab.setup(
                c,
                &json!({"width":1280,"height":720,"scale":1}),
                self.offline,
            )
            .await?;
            entry.insert(tab);
        }
        let active = tabs.get_mut(&selected).ok_or("unknown tab")?;
        active.cmd(c, "Page.bringToFront", json!({})).await?;
        let view = activate(active, c).await?;
        if k == "closetab" {
            if let Some(old) = self.targets.get(&key) {
                c.send("", "Target.closeTarget", json!({"targetId":old}))
                    .await?;
            }
            self.targets.remove(&key);
            self.sessions.retain(|(id, _), _| *id != key);
        }
        self.active = Some(selected);
        self.frames.clear();
        self.saved
            .retain(|(id, _), _| self.targets.contains_key(id));
        tabs.retain(|id, _| self.targets.contains_key(id));

        Ok((format!("TAB {selected}"), view))
    }
}
