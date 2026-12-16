use crate::{ProviderId, Rest, Search};

pub(crate) enum Mode {
    Fixed(ProviderId),
    Auto(Vec<ProviderId>),
}

pub struct Settings {
    pub(crate) mode: Option<Mode>,
    tinyfish_cost_allowed: bool,
    configured: Vec<ProviderId>,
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
            configured: if tinyfish_configured {
                vec![ProviderId::Tinyfish]
            } else {
                vec![]
            },
        }
    }

    #[cfg(test)]
    pub(crate) fn fixture_allow_codex(&mut self) {
        self.configured.push(ProviderId::Codex);
    }

    pub(crate) fn state(&self, id: ProviderId) -> &'static str {
        let selected = match &self.mode {
            Some(Mode::Fixed(fixed)) => *fixed == id,
            Some(Mode::Auto(order)) => {
                order.contains(&id)
                    && (id != ProviderId::Codex
                        || order.iter().any(|direct| {
                            *direct != ProviderId::Codex && self.state(*direct) == "available"
                        }))
            }
            None => false,
        };
        if !selected || (id == ProviderId::Tinyfish && !self.tinyfish_cost_allowed) {
            "disabled"
        } else if id != ProviderId::Firecrawl && !self.configured.contains(&id) {
            "not_configured"
        } else {
            "available"
        }
    }
}

fn automatic_order(order: Option<&str>) -> Option<Vec<ProviderId>> {
    let mut parsed = Vec::new();
    for value in order
        .unwrap_or("firecrawl,tinyfish,exa,parallel,tavily")
        .split(',')
    {
        let id = ProviderId::parse(value.trim())?;
        if parsed.contains(&id) {
            return None;
        }
        parsed.push(id);
    }
    // Codex is selected last even if it appeared earlier in the operator list.
    if let Some(position) = parsed.iter().position(|id| *id == ProviderId::Codex) {
        parsed.remove(position);
        parsed.push(ProviderId::Codex);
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
        let mut rest = Rest::default();
        if matches!(mode.as_deref(), Some("codex" | "auto")) {
            rest.enable_codex();
        }
        let valid = mode.as_deref().is_none_or(|value| {
            (value != "auto" && ProviderId::parse(value).is_none()) || load_keys(&mut rest)
        });
        let mut settings = Settings::local(
            mode.as_deref().filter(|_| valid),
            order.as_deref(),
            allow_cost,
            false,
        );
        if rest.configured(ProviderId::Codex)
            && let Some(Mode::Auto(order)) = settings.mode.as_mut()
            && !order.contains(&ProviderId::Codex)
        {
            order.push(ProviderId::Codex);
        }
        settings.configured = ProviderId::ALL
            .into_iter()
            .filter(|id| rest.configured(*id))
            .collect();
        Self::new(settings, rest)
    }
}

fn load_keys(rest: &mut Rest) -> bool {
    #[cfg(target_os = "linux")]
    {
        let Some(home) = std::env::var_os("HOME") else {
            return true;
        };
        match harmony_storage::load_websearch_keys(&std::path::PathBuf::from(home)) {
            Ok(Some(keys)) => {
                for id in ProviderId::ALL {
                    rest.set_key(id, keys.key(id.key()));
                }
            }
            Ok(None) => (),
            Err(harmony_storage::Error::Io(error))
                if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return false,
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = rest;
    true
}
