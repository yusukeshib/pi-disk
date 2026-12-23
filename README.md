# pi-disk

A [pi](https://github.com/earendil-works/pi) extension that shows free disk
space and tells root agents when a filesystem they write to runs low, so they
clean up before the disk fills. On a full disk, builds fail and
[babysit](https://github.com/yusukeshib/babysit) cannot start sessions.

## Install

```sh
pi install npm:@yusukeshib/pi-disk
```

## What it adds

- **Footer status.** The filesystem with the least free share among the
  session's working directory and the babysit state directory (`~/.babysit`):

  ```
  disk /home 389 GiB free (38%)
  ```

  `⚠` marks a filesystem below 20% free. Checked every minute.
- **`disk_usage` tool.** Agents can read the free space of the same
  filesystems, and of any other path, as plain text.
- **Notes to root agents.** A root agent is a pi session with no babysit
  parent: a session you started yourself, or an agent started with
  `noParent`. Agents with a parent are never told; their root agent decides
  what to remove. Levels by free share:

  | Free | Who is told |
  | --- | --- |
  | below 20%, below 10% | one root agent on the host, then the next one every 10 minutes while the level stays |
  | below 5% | every root agent |
  | below 2% | every root agent, also asked not to start large writes |

  Each agent is told once per level. Leaving a level needs 2 points more
  than its threshold, so a level does not flap. Who was told at the first two
  levels is kept in `~/.pi/agent/cache/pi-disk/<device>.json`, shared by every
  pi session on the host. When that file cannot be written, nobody is told at
  those levels until it can; the last two levels do not use it.

  A note looks like

  ```
  [disk: /home: 85.0 GiB free of 1024 GiB (8.3%). Every agent on this host shares it; when it is full, babysit cannot start sessions and builds fail. Remove your own finished work: ... Other root agents are told one at a time.]
  ```

  It is shown in the transcript as one dim line. It goes out as steering
  when a tool call starts, since a model call follows anyway; a note that
  comes while the agent is idle waits for its next run. It never starts a
  run itself, so an idle agent is told when it next works.

## Development

```sh
npm install
npm run check   # tsc --noEmit && bun test
```

## License

MIT
