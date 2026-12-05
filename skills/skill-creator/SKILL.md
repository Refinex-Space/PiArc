---
name: skill-creator
description: Create or revise a reusable Agent Skill from a workflow, examples or existing instructions. Use for authoring and testing skills for PiArc or another agent.
argument-hint: "[workflow, target agent or destination]"
---
Determine the recurring task, the intended reader, one realistic input and an observable successful result. Use the request or existing examples first. Ask about a missing decision only when it changes the resulting workflow. For a revision, inspect the current skill and copy its complete tree into a fresh private working directory inside this checkout. Keep ancillary files and unrelated instructions intact.

Draft in a folder named after the skill. Start SKILL.md with YAML containing name and description. Match the folder name. Use 1–64 lowercase letters, digits or hyphens, without doubled or edge hyphens. Prefer ASCII for compatibility with Pi’s name diagnostics; honor an explicitly requested lowercase Unicode name. The description (1–1024 characters) should make the right task recognizable and distinguish its nearest alternative. Write actionable Markdown after the frontmatter. Put substantial optional material in references, repeated deterministic operations in scripts and templates in assets. Link them relative to the skill. Preserve the author's license and client-specific metadata. Add hooks or tool grants only when requested and justified.

Exercise the intended workflow on representative input; for trigger tuning, include a similar request that should use a different skill. For consequential workflows compare the result against the original workflow on the same input. Exercise scripts you authored in an isolated fixture, with the permissions available for this task. Record what you actually verified.

Use PublishSkill with the drafted directory, operation create and the user's intended destination. Omit destination for the PiArc user default. The destination parameter is the parent of the final skill folder; if the user supplies the complete skill path, pass it verbatim with exactDirectory true. Resolve an ambiguous path or client with the user. Core checks the files and handles write confirmation. Honor a confirmed location even for another agent. Report the returned path and availability. Clean up only staging files you created after a successful publication.

When only another client is named, use its requested scope. Conventional personal roots are `~/.claude/skills` for Claude Code, `~/.agents/skills` for Codex, and `~/.config/opencode/skills` for OpenCode; honor explicit paths and configured profiles. Shared locations can also be visible to PiArc.
