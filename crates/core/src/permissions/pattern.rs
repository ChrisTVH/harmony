//! Bounded whole-resource matching for permission rules.

// Whole-value glob over Unicode scalars; '*' matches any sequence, '?' one scalar.
// Linear space in the resource length and bounded inputs; no regex backtracking.
pub(super) fn glob(pattern: &str, value: &str) -> bool {
    if !pattern.contains(['*', '?']) {
        return pattern == value;
    }
    if pattern == "*" {
        return true;
    }
    let input: Vec<char> = value.chars().collect();
    let mut row = vec![false; input.len() + 1];
    row[0] = true;
    for ch in pattern.chars() {
        if ch == '*' {
            for i in 1..row.len() {
                row[i] |= row[i - 1];
            }
        } else {
            for i in (1..row.len()).rev() {
                row[i] = row[i - 1] && (ch == '?' || ch == input[i - 1]);
            }
            row[0] = false;
        }
    }
    row[input.len()]
}
