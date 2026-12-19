import { basename } from "node:path";
import {
  sessionLastOpened,
  type SessionMenu,
  type SessionMenuRow,
} from "../tui/screens/session-library.ts";
import type { LibrarySession } from "./library.ts";

export type LibraryAction = {
  kind: "open" | "open-children" | "restore" | "archive" | "delete";
  session: LibrarySession;
};

export function libraryMenu(
  entries: readonly LibrarySession[],
  cwd: string,
  activeId: string,
  activeFile: string | undefined,
  children: (signal: AbortSignal) => Promise<SessionMenu<never>>,
): SessionMenu<LibraryAction> {
  const projects = new Map<string, LibrarySession[]>([[cwd, []]]);
  for (const session of entries) {
    const group = projects.get(session.cwd) ?? [];
    group.push(session);
    projects.set(session.cwd, group);
  }
  const project = (
    folder: string,
    sessions: readonly LibrarySession[],
  ): SessionMenuRow<LibraryAction> => {
    const currentProject = folder === cwd;
    const saved = (archived: boolean): SessionMenu<LibraryAction> => ({
      title: archived ? "Archived" : "Saved sessions",
      empty: archived ? "No archived sessions." : "No saved sessions.",
      rows: sessions
        .filter((session) => session.archived === archived)
        .map((session) => {
          const current =
            !archived && session.id === activeId && session.name === activeFile;
          const label =
            session.title ?? "Untitled session · " + session.id.slice(-8);
          const action = (
            kind: LibraryAction["kind"],
            text: string,
          ): SessionMenuRow<LibraryAction> => ({
            label: text,
            value: { kind, session },
          });
          return {
            label: current ? label + " · Current session" : label,
            detail:
              sessionLastOpened(session.lastOpened) +
              (session.parent ? " · Fork" : ""),
            search: session.id,
            branch: {
              title: label,
              rows: archived
                ? [action("restore", "Restore")]
                : [
                    ...(current
                      ? [{ label: "Children", load: children }]
                      : [
                          action("open", "Open"),
                          ...(currentProject
                            ? [
                                action(
                                  "open-children",
                                  "Open and view children",
                                ),
                              ]
                            : []),
                        ]),
                    ...(session.parent
                      ? []
                      : [
                          action("archive", "Archive"),
                          action("delete", "Delete"),
                        ]),
                  ],
            },
          };
        }),
    });
    const label = basename(folder) || folder;
    return {
      label: currentProject ? "Current project · " + label : label,
      detail: folder,
      branch: {
        title: currentProject ? "Current project · " + label : label,
        rows: [
          { label: "Saved sessions", branch: saved(false) },
          { label: "Archived", branch: saved(true) },
        ],
      },
    };
  };
  const other = [...projects]
    .filter(([folder]) => folder !== cwd)
    .sort(([a], [b]) => a.localeCompare(b));
  return {
    title: "Sessions",
    rows: [
      project(cwd, projects.get(cwd)!),
      {
        label: "Other projects",
        branch: {
          title: "Other projects",
          empty: "No saved sessions in other projects.",
          rows: other.map(([folder, sessions]) => project(folder, sessions)),
        },
      },
      ...(activeFile
        ? [{ label: "Children of current session", load: children }]
        : []),
    ],
  };
}
