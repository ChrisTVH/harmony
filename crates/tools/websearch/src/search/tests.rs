use std::collections::VecDeque;

use serde_json::json;

use super::*;

#[derive(Default)]
struct Fixture {
    results: VecDeque<Result<Vec<Hit>, SearchError>>,
    calls: Vec<(ProviderId, String, Duration)>,
}

impl Provider for Fixture {
    fn search(
        &mut self,
        id: ProviderId,
        query: &str,
        timeout: Duration,
    ) -> Result<Vec<Hit>, SearchError> {
        self.calls.push((id, query.into(), timeout));
        self.results
            .pop_front()
            .expect("unexpected provider request")
    }
}

fn search_fixture(
    mode: &str,
    order: Option<&str>,
    results: Vec<Result<Vec<Hit>, SearchError>>,
) -> Search<Fixture> {
    Search::new(
        Settings::local(Some(mode), order, true, true),
        Fixture {
            results: results.into(),
            ..Fixture::default()
        },
    )
}

fn params() -> Option<Value> {
    Some(json!({"query":"  cangrejo 🦀  "}))
}

fn called(search: &Search<Fixture>) -> Vec<ProviderId> {
    search.provider.calls.iter().map(|call| call.0).collect()
}

#[test]
fn automatic_fallback_only_for_rate_or_quota_and_preserves_configured_order() {
    for kind in [ErrorKind::RateLimited, ErrorKind::QuotaExhausted] {
        let mut search = search_fixture(
            "auto",
            Some("tinyfish, firecrawl"),
            vec![Err(kind.into()), Ok(vec![])],
        );
        let budget = Duration::from_secs(2);
        let output = search
            .query_before(params(), Instant::now() + budget)
            .unwrap();
        assert_eq!(output.provider, ProviderId::Firecrawl);
        assert!(output.results.is_empty());
        assert_eq!(
            called(&search),
            [ProviderId::Tinyfish, ProviderId::Firecrawl]
        );
        assert!(
            search
                .provider
                .calls
                .iter()
                .all(|(_, query, time)| query == "cangrejo 🦀" && *time <= budget)
        );
        assert!(search.provider.calls[1].2 <= search.provider.calls[0].2);
    }
    let mut search = search_fixture(
        "auto",
        None,
        vec![
            Err(ErrorKind::QuotaExhausted.into()),
            Err(ErrorKind::RateLimited.into()),
        ],
    );
    assert_eq!(
        search.query(params()).err().unwrap().kind,
        ErrorKind::ProvidersExhausted
    );
    assert_eq!(
        called(&search),
        [ProviderId::Firecrawl, ProviderId::Tinyfish]
    );
}

#[test]
fn fixed_explicit_auth_invalid_response_and_empty_do_not_rotate() {
    for (mode, params) in [
        ("firecrawl", params()),
        ("auto", Some(json!({"query":"rust","provider":"firecrawl"}))),
    ] {
        let failure = SearchError {
            kind: ErrorKind::RateLimited,
            retry_after_seconds: Some(23),
        };
        let mut search = search_fixture(mode, None, vec![Err(failure)]);
        let error = search.query(params).err().unwrap();
        assert_eq!(
            (error.kind, error.retry_after_seconds),
            (ErrorKind::RateLimited, Some(23))
        );
        assert_eq!(called(&search), [ProviderId::Firecrawl]);
    }
    for kind in [
        ErrorKind::AuthenticationFailed,
        ErrorKind::InvalidProviderResponse,
        ErrorKind::Timeout,
        ErrorKind::TransportError,
    ] {
        let mut search = search_fixture("auto", None, vec![Err(kind.into())]);
        assert_eq!(search.query(params()).err().unwrap().kind, kind);
        assert_eq!(called(&search), [ProviderId::Firecrawl]);
    }
    let mut search = search_fixture("auto", None, vec![Ok(vec![])]);
    assert!(search.query(params()).unwrap().results.is_empty());
    assert_eq!(called(&search), [ProviderId::Firecrawl]);
}

#[test]
fn disabled_unavailable_and_invalid_order_do_not_call_a_provider() {
    for (mode, order, cost, key, expected) in [
        (None, None, true, true, ErrorKind::SearchDisabled),
        (
            Some("auto"),
            Some("firecrawl,firecrawl"),
            true,
            true,
            ErrorKind::SearchDisabled,
        ),
        (
            Some("auto"),
            Some("tinyfish"),
            false,
            true,
            ErrorKind::ProvidersExhausted,
        ),
        (
            Some("auto"),
            Some("tinyfish"),
            true,
            false,
            ErrorKind::ProvidersExhausted,
        ),
        (
            Some("tinyfish"),
            None,
            false,
            true,
            ErrorKind::ProviderNotAvailable,
        ),
    ] {
        let mut search = Search::new(Settings::local(mode, order, cost, key), Fixture::default());
        assert_eq!(search.providers().len(), 2);
        assert_eq!(search.query(params()).err().unwrap().kind, expected);
        assert!(called(&search).is_empty());
    }
    let mut search = search_fixture("firecrawl", None, vec![]);
    let blocked = Some(json!({"query":"rust","provider":"tinyfish"}));
    assert_eq!(
        search.query(blocked).err().unwrap().kind,
        ErrorKind::ProviderNotAvailable
    );
    assert!(called(&search).is_empty());
}

#[test]
fn unicode_boundary_and_total_deadline_are_checked_before_dispatch() {
    let mut search = search_fixture("auto", None, vec![Ok(vec![])]);
    let exact = "🦀".repeat(MAX_QUERY_BYTES / 4);
    assert_eq!(
        search
            .query(Some(json!({"query":format!(" {exact} ")})))
            .unwrap()
            .provider,
        ProviderId::Firecrawl
    );
    assert_eq!(search.provider.calls[0].1, exact);
    let over = Some(json!({"query":format!("{exact}a")}));
    assert_eq!(
        search.query(over).err().unwrap().kind,
        ErrorKind::InvalidRequest
    );
    assert_eq!(
        search
            .query_before(params(), Instant::now())
            .err()
            .unwrap()
            .kind,
        ErrorKind::Timeout
    );
    assert_eq!(called(&search), [ProviderId::Firecrawl]);
}

#[test]
fn reviewed_providers_bound_dispatch_and_fallback() {
    let mut search = search_fixture("auto", Some("tinyfish,firecrawl"), vec![Ok(vec![])]);
    let reviewed = Some(json!({"query":"rust","reviewed_providers":["firecrawl"]}));
    assert_eq!(
        search.query(reviewed.clone()).unwrap().provider,
        ProviderId::Firecrawl
    );
    assert_eq!(called(&search), [ProviderId::Firecrawl]);

    let mut search = search_fixture("tinyfish", None, vec![]);
    assert_eq!(
        search.query(reviewed).err().unwrap().kind,
        ErrorKind::ProviderNotAvailable
    );
    for invalid in [
        json!(null),
        json!([]),
        json!(["unknown"]),
        json!(["tinyfish", "tinyfish"]),
    ] {
        assert_eq!(
            search
                .query(Some(json!({"query":"rust","reviewed_providers":invalid})))
                .err()
                .unwrap()
                .kind,
            ErrorKind::InvalidRequest
        );
    }
    assert!(called(&search).is_empty());

    let mut search = search_fixture(
        "auto",
        None,
        vec![Err(ErrorKind::RateLimited.into()), Ok(vec![])],
    );
    let reviewed = Some(json!({"query":"rust","reviewed_providers":["firecrawl","tinyfish"]}));
    assert_eq!(
        search.query(reviewed).unwrap().provider,
        ProviderId::Tinyfish
    );
    assert_eq!(
        called(&search),
        [ProviderId::Firecrawl, ProviderId::Tinyfish]
    );
}
