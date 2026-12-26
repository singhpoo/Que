//! Build a bounded execution plan from the current document. Never move a
//! read across a wait, an input, a navigation or a context change.
use super::*;

const MAX_READS: usize = 8;

// An ordinary reference click needs both a revision check and a hit test.
// Only the check can run ahead. The browser input still waits for Rust to
// accept the observed view, result guards and any earlier edit confirmations.
pub(crate) fn click(tab: &Tab, step: &V) -> Option<u64> {
    if step["kind"] != "click"
        || step["ref"].is_null()
        || tab.frame.is_some()
        || tab.controls.has_held_input()
        || tab.view.viewport
        || tab.view.brief.is_some()
        || !tab.view.folded.is_empty()
    {
        return None;
    }
    let mut target = step.clone();
    resolve(&tab.view, &mut target).ok()?;
    let id = target["ref"].as_u64()?;
    tab.view.positions.contains_key(&id).then_some(id)
}

fn immediate(step: &V) -> bool {
    matches!(
        step["kind"].as_str(),
        Some("find" | "get" | "text" | "options" | "viewport")
    ) && step["ms"].is_null()
        && step["condition"].is_null()
}

// Resolve only a contiguous prefix. A name may refer to a different element
// after a patch, so the renderer abandons the suffix on *any* index update.
// Leave an unresolved name in the queue to fail at its original step.
pub(super) fn extend(view: &View, batch: &VecDeque<V>, first: &mut V) {
    if !immediate(first) || batch.len() < 2 {
        return;
    }
    let mut reads = Vec::new();
    for next in batch.iter().skip(1).take(MAX_READS - 1) {
        if !immediate(next) {
            break;
        }
        let mut step = next.clone();
        if resolve(view, &mut step).is_err() {
            break;
        }
        reads.push(step);
    }
    if !reads.is_empty() {
        first["reads"] = V::Array(reads);
    }
}

// Consumed synchronously by the ordinary command loop, never retained across
// a PAUSE or request. Preserve each logical step and its own failure location.
pub(super) fn answer(value: V) -> V {
    if let Some(error) = value["error"].as_str() {
        json!({"reason":error})
    } else {
        json!({"query":value})
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn count(src: &str) -> usize {
        let steps = parse(src).unwrap();
        let mut first = steps[0].clone();
        extend(&View::default(), &steps, &mut first);
        first["reads"].as_array().map_or(1, |v| v.len() + 1)
    }
    #[test]
    fn plan_only_immediate_reads_in_one_context() {
        assert_eq!(count("viewport;find role button;options 4;get 3;text 2"), 5);
        assert_eq!(count("get 1;get missing;find role link"), 1);
        for boundary in [
            "wait 1",
            "find role button wait 0",
            "find role button gone 10",
            "click 3",
            "fill 2 abc",
            "observe",
            "full",
            "expect Done",
            "image",
        ] {
            assert_eq!(
                count(&format!("get 1;viewport;{boundary};get 3")),
                2,
                "{boundary}"
            );
        }
        assert_eq!(count("find role link wait 10;viewport"), 1);
        assert_eq!(count(&["viewport"; 64].join(";")), MAX_READS);
    }
}
