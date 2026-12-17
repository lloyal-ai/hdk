# @lloyal-labs/media-ability

**Let your agents look at what the user shared.**

HDK Ability `lloyal/media`: an image or a video shared or attached to the conversation is something an agent can look at, by its id, when its task needs it. A video can be watched whole or a span at a time, its frames with what was said in it, and the moments an agent saw are cited by content address, so a citation plays the video at that moment.

| Tool | What agents get |
| --- | --- |
| `look` | The image in front of them |
| `watch` | The video, or the span from `from` to `to` seconds, in front of them, with a `cite` for the moment the span starts at |

Protocol: `media` · Images and videos reach the ability as the assets available to a run (`ToolContext.attachments`), read from the store at each call. The table of contents, each item by its id with a video's length and whether it was transcribed, is published via `Source.promptData(attachments)` for spine placement. Requires the `vision` capability. Distributed through the signed channel.
