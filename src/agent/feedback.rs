//! A compact copy of facts already in this reply, for hosts that project
//! only part of the transcript. Never scan the page again or send input.
use super::*;

pub(super) fn labels(options: &[V]) -> V {
    V::Array(
        options
            .iter()
            .map(|option| {
                let mut item = V::Null;
                for key in ["disabled", "group", "clipped"] {
                    if !option[key].is_null() {
                        item[key] = option[key].clone();
                    }
                }
                if item.is_null() {
                    return option["label"].clone();
                }
                item["label"] = option["label"].clone();
                item
            })
            .collect(),
    )
}

fn menu(row: &V, options: &[V], next: &V) -> V {
    let mut item = json!({"id":id(row), "choices":labels(options)});
    if let Some(i) = options.iter().position(|option| option["selected"] == true) {
        item["picked"] = json!(i);
    }
    if next.is_u64() {
        item["next"] = next.clone();
    }
    if row["menuOpen"] == true {
        item["open"] = json!(true);
    }
    item
}

#[derive(Default)]
pub(super) struct Feedback {
    // Store only touched menu IDs. Resolve them against the *final*
    // selected view so removed or superseded controls cannot leak through.
    menus: Vec<u64>,
    refused: Option<(usize, V)>,
    blocker: V,
    changed: V,
}

impl Feedback {
    pub(super) fn changed(&mut self, guard: &V) {
        self.changed = json!({"target":guard["target"],"container":guard["container"],
            "role":guard["role"],"dispatched":false});
    }

    pub(super) fn record(&mut self, delta: &V, step: usize) {
        if delta["nodes"].is_array() || delta["refresh"].is_string() {
            self.menus.clear();
            self.refused = None;
        }
        for key in ["nodes", "upsert"] {
            if let Some(nodes) = delta[key].as_array() {
                for row in nodes {
                    if row["choices"].is_array() && !self.menus.contains(&id(row)) {
                        self.menus.push(id(row));
                    }
                }
            }
        }
        if delta["blocker"].is_object() {
            self.blocker = delta["blocker"].clone();
        }
        if delta["query"]["options"].is_array()
            && matches!(delta["reason"].as_str(), Some("no_match" | "ambiguous"))
        {
            self.refused = Some((step, delta["query"].clone()));
        }
    }

    pub(super) fn attach(self, reply: &mut V, view: Option<&View>) {
        if reply["status"] == "ERROR" || reply["dispatched"].is_null() {
            return;
        }
        let mut facts = V::Null;
        for k in ["startupBlank", "unconfirmedRef", "limits"] {
            if !reply[k].is_null() {
                facts[k] = reply[k].clone();
            }
        }
        let current = view.filter(|v| {
            v.initialized
                && !v.viewport
                && v.brief.is_none()
                && v.folded.is_empty()
                && !matches!(
                    reply["reason"].as_str(),
                    Some("popup" | "observation_unavailable" | "post_click_unavailable")
                )
        });
        let row = |i: &u64| {
            current
                .and_then(|v| v.positions.get(i).map(|&pos| &v.rows[pos]))
                .filter(|n| n["masked"] != true)
        };
        let at = &reply["at"];
        if reply["reason"] == "state_changed"
            && reply["dispatched"] == false
            && !self.changed.is_null()
        {
            facts["changed"] = self.changed;
        }
        if reply["reason"] == "occluded" && reply["dispatched"] == false {
            let mut blocked = at.clone();
            blocked["dispatched"] = json!(false);
            if self.blocker.is_object() {
                blocked["target"] = self.blocker["target"].clone();
                blocked["blocker"] = self.blocker;
            }
            if let Some(n) = blocked["target"].as_u64().as_ref().and_then(row) {
                let mut observed = json!({"name": n["name"].as_str().unwrap_or("").chars().take(96).collect::<String>()});
                for field in ["checked", "pressed", "selected", "disabled"] {
                    if !n[field].is_null() {
                        observed[field] = n[field].clone();
                    }
                }
                blocked["observed"] = observed;
            }
            facts["blocked"] = blocked;
        }
        let mut menus = vec![];
        for i in self.menus {
            if let Some(n) = row(&i)
                && let Some(items) = n["choices"].as_array()
            {
                menus.push(menu(n, items, &n["nextChoice"]));
            }
        }
        // A selection miss can include labels even with closed previews
        // disabled. Never attach a stale query from an earlier command.
        if let Some((step, q)) = self.refused
            && at["step"] == step
            && reply["executed"] == step
            && at["command"] == "select"
            && reply["dispatched"] == false
            && matches!(reply["reason"].as_str(), Some("no_match" | "ambiguous"))
            && let Some(n) = q["id"].as_u64().as_ref().and_then(row)
            && (at["target"] == q["id"] || at["target"] == n["name"])
            && let Some(items) = q["options"].as_array()
        {
            let item = menu(n, items, &q["next"]);
            if let Some(old) = menus.iter_mut().find(|v| v["id"] == q["id"]) {
                *old = item;
            } else {
                menus.push(item);
            }
        }
        if !menus.is_empty() {
            facts["menus"] = V::Array(menus);
        }
        if !facts.is_null() {
            reply["feedback"] = facts;
        }
    }
}
