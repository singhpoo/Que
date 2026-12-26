use super::*;

#[test]
fn sparse_changes_match_full_reconciliation() {
    let mut fast = View::default();
    let mut slow = View::default();
    let mut rows: Vec<_> = (1..=128)
        .map(|k| json!({"id":k,"role":"button","action":true,"name":"Go","parent":0}))
        .collect();
    assert_eq!(
        fast.update(rows.clone(), ReadMode::Snapshot, true),
        slow.update(rows.clone(), ReadMode::Snapshot, true)
    );
    for round in 0..160 {
        if round % 13 == 0 {
            rows.rotate_left(7);
            assert_eq!(
                fast.update(rows.clone(), ReadMode::Changes, false),
                slow.update(rows.clone(), ReadMode::Changes, false)
            );
        }
        let mut changes = vec![];
        for (i, row) in rows.iter_mut().enumerate() {
            if (i + round * 5) % 17 != 0 {
                continue;
            }
            let previous = row.clone();
            match round % 6 {
                0 => row["disabled"] = json!(true),
                1 => row["disabled"] = json!(false),
                2 => row["name"] = json!(format!("New {round}")),
                3 => row["focus"] = json!(true),
                4 => row["parent"] = json!(round),
                _ => row["text"] = json!(round),
            }
            if *row != previous {
                changes.push(row.clone())
            }
        }
        assert_eq!(
            fast.patch(changes).unwrap(),
            slow.update(rows.clone(), ReadMode::Changes, false)
        );
        assert_eq!(fast.rows, slow.rows);
        assert_eq!(fast.positions, slow.positions);
    }
}

#[test]
fn invalid_patch_is_atomic() {
    let mut v = View::default();
    v.update(
        vec![json!({"id":2}), json!({"id":3})],
        ReadMode::Snapshot,
        true,
    );
    let before = v.rows.clone();
    for ids in [[2, 2], [3, 2], [2, 99]] {
        assert!(
            v.patch(
                ids.into_iter()
                    .map(|n| json!({"id":n,"name":"invalid"}))
                    .collect()
            )
            .is_err()
        );
        assert_eq!(v.rows, before);
        assert_eq!(v.rev, 1);
    }
}
