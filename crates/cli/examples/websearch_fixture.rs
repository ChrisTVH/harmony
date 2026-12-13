//! Offline executable for the base Pi test; never part of the installed CLI.
use harmony_websearch::{ErrorKind, Hit, Provider, ProviderId, Search, SearchError, Settings};
use std::{io, time::Duration};

struct Fixture;

impl Provider for Fixture {
    fn search(
        &mut self,
        id: ProviderId,
        query: &str,
        _: Duration,
    ) -> Result<Vec<Hit>, SearchError> {
        assert!(matches!(id, ProviderId::Firecrawl));
        match query {
            "Rust 🦀" => Ok(vec![Hit {
                url: "https://example.org/rust".into(),
                title: Some("Rust [notes]".into()),
                snippet: Some("Fixture excerpt".into()),
                published_at: None,
            }]),
            "empty" => Ok(Vec::new()),
            "limit" => Err(SearchError {
                kind: ErrorKind::RateLimited,
                retry_after_seconds: Some(23),
            }),
            "cancel" => panic!("pre-cancelled call reached the backend"),
            "wait" => {
                std::thread::sleep(Duration::from_secs(30));
                panic!("cancelled call did not stop the backend")
            }
            "oversize" => Ok(vec![Hit {
                url: "https://example.org/large".into(),
                title: None,
                snippet: Some("🦀".repeat(17_000)),
                published_at: None,
            }]),
            _ => panic!("unexpected fixture query"),
        }
    }
}

fn main() -> io::Result<()> {
    harmony::serve(
        io::stdin().lock(),
        io::stdout().lock(),
        Search::new(Settings::from_mode(Some("firecrawl")), Fixture),
    )
}
