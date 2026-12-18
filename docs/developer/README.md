# Develop Harmony

Start with the ownership map, then follow a request or a child session
through the code. The [user guide](../user/README.md) explains how to use
these features.

| Read | To understand |
| --- | --- |
| [Architecture](design/architecture.md) | Which layer owns a change and which dependencies are allowed. |
| [Concepts](design/concepts.md) | Agents, sessions, authority, and where local data belongs. |
| [Request lifecycle](design/request-lifecycle.md) | How a Read crosses Pi, the Rust backend, and the delivery check. |
| [Session lifecycle](design/session-lifecycle.md) | How a saved child opens, continues, stops, and is archived. |
| [Testing](guides/testing.md) | Which checks to run and how to exercise a real Pi entry point. |
