# Skills

A skill is a saved procedure for a recurring task. It tells the agent how to
work; it does not grant access to files or tools.

```text
/skills
/skills catalog-docs Review the settings reference for consistency.
```

The first command shows available skills. The second works if the project has
a skill named `catalog-docs`. Harmony's picker can show both Harmony and Pi
skills. Pi also offers `/skill:<name>` for its native skills when skill commands
are enabled.

Use [instructions](instructions.md) for rules that should apply across tasks.
See [Pi's skills guide](https://docs.pi.dev/latest/skills) to write a Pi skill.
