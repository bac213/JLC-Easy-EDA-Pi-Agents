use super::*;
use std::str::SplitWhitespace;

fn nm(words: &mut SplitWhitespace<'_>) -> i64 {
    words.next().unwrap().parse().unwrap()
}

fn bounds(words: &mut SplitWhitespace<'_>) -> BoundsNm {
    BoundsNm {
        min_x_nm: nm(words),
        min_y_nm: nm(words),
        max_x_nm: nm(words),
        max_y_nm: nm(words),
    }
}

fn point(words: &mut SplitWhitespace<'_>) -> PointNm {
    PointNm {
        x_nm: nm(words),
        y_nm: nm(words),
    }
}

fn fixture(line: &str) -> (&str, PlacementProblem, Vec<Translation>) {
    let w = &mut line.split_whitespace();
    let name = w.next().unwrap();
    let problem = PlacementProblem {
        usable: bounds(w),
        anchor: bounds(w),
        gap_nm: nm(w),
        grid_nm: nm(w),
        max_reach_nm: nm(w),
        obstacles: (0..nm(w)).map(|_| bounds(w)).collect(),
        parts: (0..nm(w))
            .map(|_| Peripheral {
                id: w.next().unwrap().to_owned(),
                bounds: bounds(w),
                pin: point(w),
                target: point(w),
            })
            .collect(),
    };
    let expected = (0..nm(w))
        .map(|_| Translation {
            id: w.next().unwrap().to_owned(),
            dx_nm: nm(w),
            dy_nm: nm(w),
        })
        .collect();
    assert_eq!(w.next(), None);
    (name, problem, expected)
}

const CASES: &str = include_str!("fixtures.txt");

#[test]
fn matches_typescript() {
    assert_eq!(CASES.lines().count(), 17);
    for line in CASES.lines() {
        let (name, problem, expected) = fixture(line);
        assert_eq!(solve_peripherals(&problem).unwrap(), expected, "{name}");
    }
}

#[test]
#[ignore = "requires a stream of TypeScript solver calls from pcb-rust-fixtures.mjs --replay"]
fn replay() {
    let mut count = 0;
    for line in std::io::stdin().lines() {
        let line = line.unwrap();
        let (name, problem, expected) = fixture(&line);
        assert_eq!(solve_peripherals(&problem).unwrap(), expected, "{name}");
        count += 1;
    }
    assert!(count > 0, "missing TypeScript reference stream");
    println!("{count} solver calls matched");
}

#[test]
fn input_order_and_repeated_obstacles_do_not_change_placement() {
    for line in CASES.lines() {
        let (name, mut problem, expected) = fixture(line);
        problem.parts.reverse();
        problem.obstacles.reverse();
        problem.obstacles.extend_from_within(..);
        assert_eq!(solve_peripherals(&problem).unwrap(), expected, "{name}");
    }
}

#[test]
fn reject_invalid_inputs() {
    let (_, mut p, _) = fixture(CASES.lines().next().unwrap());
    let original = p.parts[0].pin.x_nm;
    p.parts[0].pin.x_nm = i64::MIN;
    assert!(solve_peripherals(&p).is_err());
    p.parts[0].pin.x_nm = original;
    p.parts.push(p.parts[0].clone());
    assert!(solve_peripherals(&p).is_err());
    p.parts.clear();
    assert!(solve_peripherals(&p).unwrap().is_empty());
    p.grid_nm = 0;
    assert!(solve_peripherals(&p).is_err());
}

#[test]
fn signed_grid_rounding_and_large_distances() {
    // JS orders strings by UTF-16 code units, even for non-BMP identifiers.
    assert_eq!(
        compare_id("A\u{10000}", "A\u{e000}"),
        std::cmp::Ordering::Less
    );
    assert_eq!(round_grid_steps_i128(-15, 10), -1);
    assert_eq!(round_grid_steps_i128(15, 10), 2);
    let d = 100_000_000_000_000;
    assert!(within_reach(d, 0, d));
    assert!(!within_reach(d, 1, d));
    assert!(is_shorter(d, 0, d, 1));
}
