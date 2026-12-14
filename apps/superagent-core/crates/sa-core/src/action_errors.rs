// Shared action-name suggestion + unknown-action error formatting.

pub(crate) fn suggest_closest_action(value: &str, options: &[&str]) -> Option<String> {
    fn distance(a: &str, b: &str) -> usize {
        let a_chars: Vec<char> = a.chars().collect();
        let b_chars: Vec<char> = b.chars().collect();
        let mut dp: Vec<Vec<usize>> = (0..=a_chars.len())
            .map(|i| {
                let mut row = vec![0usize; b_chars.len() + 1];
                row[0] = i;
                row
            })
            .collect();
        for j in 0..=b_chars.len() {
            dp[0][j] = j;
        }
        for i in 1..=a_chars.len() {
            for j in 1..=b_chars.len() {
                dp[i][j] = if a_chars[i - 1] == b_chars[j - 1] {
                    dp[i - 1][j - 1]
                } else {
                    (dp[i - 1][j] + 1).min((dp[i][j - 1] + 1).min((dp[i - 1][j - 1] + 1)))
                };
            }
        }
        dp[a_chars.len()][b_chars.len()]
    }
    let mut best: Option<(&str, usize)> = None;
    for option in options {
        let score = distance(value, option);
        match best {
            Some((_, bs)) if bs <= score => {}
            _ => best = Some((option, score)),
        }
    }
    best.and_then(|(option, score)| {
        let threshold = (2usize).max(option.chars().count() / 3);
        if score <= threshold {
            Some(option.to_string())
        } else {
            None
        }
    })
}

pub(crate) fn format_unknown_action_error(action: &str, valid_actions: &[&str]) -> String {
    format_unknown_action_error_note(action, valid_actions, None)
}

pub(crate) fn format_unknown_action_error_note(
    action: &str,
    valid_actions: &[&str],
    note: Option<&str>,
) -> String {
    let is_missing = action.is_empty();
    let safe_action = if is_missing { "missing" } else { action };
    let suggestion = if is_missing {
        None
    } else {
        suggest_closest_action(safe_action, valid_actions)
    };
    let fix = match &suggestion {
        Some(s) => format!(
            "Use action \"{}\". Valid actions: {}.",
            s,
            valid_actions.join(", ")
        ),
        None => format!("Use one of: {}.", valid_actions.join(", ")),
    };
    let fix = match note {
        Some(n) => format!("{} {}", fix, n),
        None => fix,
    };
    let error_msg = if is_missing {
        "Action parameter is required.".to_string()
    } else {
        format!("Unknown action \"{}\".", safe_action)
    };
    format!("Error: {}\nFix: {}", error_msg, fix)
}

