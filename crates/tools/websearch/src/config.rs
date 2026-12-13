use crate::{ProviderId, Rest, Search};

pub(crate) enum Mode {
    Fixed(ProviderId),
    Auto(Vec<ProviderId>),
}

pub struct Settings {
    pub(crate) mode: Option<Mode>,
    tinyfish_cost_allowed: bool,
    tinyfish_configured: bool,
}

impl Settings {
    pub fn from_mode(mode: Option<&str>) -> Self {
        Self::local(mode, None, false, false)
    }

    pub(crate) fn local(
        mode: Option<&str>,
        order: Option<&str>,
        tinyfish_cost_allowed: bool,
        tinyfish_configured: bool,
    ) -> Self {
        let mode = match mode {
            Some("auto") => automatic_order(order).map(Mode::Auto),
            Some(mode) => ProviderId::parse(mode).map(Mode::Fixed),
            None => None,
        };
        Self {
            mode,
            tinyfish_cost_allowed,
            tinyfish_configured,
        }
    }

    pub(crate) fn state(&self, id: ProviderId) -> &'static str {
        let selected = match &self.mode {
            Some(Mode::Fixed(fixed)) => *fixed == id,
            Some(Mode::Auto(order)) => order.contains(&id),
            None => false,
        };
        if !selected || (id == ProviderId::Tinyfish && !self.tinyfish_cost_allowed) {
            "disabled"
        } else if id == ProviderId::Tinyfish && !self.tinyfish_configured {
            "not_configured"
        } else {
            "available"
        }
    }
}

fn automatic_order(order: Option<&str>) -> Option<Vec<ProviderId>> {
    let mut parsed = Vec::new();
    for value in order.unwrap_or("firecrawl,tinyfish").split(',') {
        let id = ProviderId::parse(value.trim())?;
        if parsed.contains(&id) {
            return None;
        }
        parsed.push(id);
    }
    Some(parsed)
}

impl Search<Rest> {
    pub fn from_environment() -> Self {
        let mode = std::env::var("HARMONY_WEBSEARCH_MODE").ok();
        // Non-Unicode or malformed order settings fail closed, not to the default.
        let order = std::env::var_os("HARMONY_WEBSEARCH_ORDER")
            .map(|value| value.into_string().unwrap_or_default());
        let allow_cost = matches!(
            std::env::var("HARMONY_WEBSEARCH_ALLOW_TINYFISH_COST").as_deref(),
            Ok("1")
        );
        let key = if allow_cost {
            std::env::var("HARMONY_TINYFISH_API_KEY").ok()
        } else {
            None
        };
        let rest = Rest::with_tinyfish_key(key.as_deref());
        Self::new(
            Settings::local(
                mode.as_deref(),
                order.as_deref(),
                allow_cost,
                rest.tinyfish_configured(),
            ),
            rest,
        )
    }
}
