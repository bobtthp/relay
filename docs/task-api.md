# Relay task API

Set `RELAY_API_TOKEN` on Relay to enable `/api/v1`. The client sends
`Authorization: Bearer <RELAY_API_TOKEN>` to every endpoint below. Optionally
set `RELAY_API_CODEX_ACCOUNT_ID` to select a Relay Codex account. The default
is the default Relay Codex account.

For text-to-image jobs, use `POST /api/v1/images/generations` with the same token.
See the [image generation protocol](image-api.md) for polling, cancellation,
idempotent retries, and authenticated binary downloads.

| Method | Path | Response |
| --- | --- | --- |
| GET | /api/v1/models | `items[].model` lists available IDs and `maxFrames` gives the PNG count limit |
| POST | /api/v1/tasks | HTTP 202 with `taskId`, `operationId`, `status`, and `model` |
| GET | /api/v1/tasks/{taskId} | Current status and completed result or failure |
| POST | /api/v1/tasks/{taskId}/cancel | Current status after requesting cancellation |

Structured, storyboard and inspection tasks have a 15-minute execution limit. On expiry,
Relay reports `failed` with `EXECUTION_TIMEOUT`. Allow extra time for polling
(e.g. 17 minutes total). Callers can still cancel a running task at any time.

Statuses are `running`, `completed`, `failed`, and `cancelled`. The model field is
null before the executed model is known. All task types accept an optional
top-level `model` from the model list. Use a Codex model supporting image input
for inspections. A caller may request top-level `reasoningEffort: "high"` with an explicit model advertising that effort. The effort participates in operation identity and is forwarded to Codex turn/start. Structured task snapshots retain the effective turn request.

Send JSON and multipart requests without HTTP content encoding. Compressed
request bodies receive HTTP 415 with `UNSUPPORTED_ENCODING`.

Relay hashes canonical JSON and the PNG bytes in frame order. Resubmit the same
`operationId` and content to recover the same task. Conflicting content receives
HTTP 409 with `OPERATION_CONFLICT`. Operations are persisted in the Relay data
directory and scoped to this Relay service. Run one Relay process per data
directory. If Relay restarts during execution, the original task is recovered
as failed with `RELAY_RESTARTED`. For a retryable execution failure, start a new
attempt with a new ID. A failure returns `error.code` and `error.retryable`.

## Structured output

Use a dedicated random token, separate from `RELAY_AUTH_TOKEN`. Leave
`RELAY_API_TOKEN` unset to disable the API. Only share it with trusted
backends. A token grants access to all task results in this API instance.
Requests and results can contain sensitive data and persist under
`RELAY_DATA_DIR/api-tasks` (by default `~/.relay-web/api-tasks`).
Use HTTPS between machines. Set `RELAY_API_LEAN_SESSION=1` to reduce
tool and instruction overhead when the account has a cached model catalog.

Submit a JSON object to `POST /api/v1/tasks`. Poll the returned task ID until
the status is terminal. On completion, `result` matches the supplied schema.

```json
{
  "operationId": "summary-001",
  "type": "structured",
  "context": {
    "instructions": "Summarize the input in one sentence.",
    "input": {"text": "The train leaves at noon."},
    "schema": {
      "type": "object",
      "properties": {"summary": {"type": "string"}},
      "required": ["summary"],
      "additionalProperties": false
    },
    "parts": []
  }
}
```

Use closed object schemas with all fields required. For image inputs, use
multipart with the JSON in `request` and up to 24 PNG file parts named
`image_0`, `image_1`, etc. List these names in order in `context.parts`.
The JSON limit is 64 KiB, each PNG is limited to 8 MiB, and the entire
multipart request is limited to 24 MiB. The video presets `storyboard_v2`
and `inspect_v2` accept this multipart format. Inspection requires images.

## Per-task usage

A task snapshot can include `startedAt` and `finishedAt` in Unix milliseconds, `requestJsonBytes`, `imageCount`, and `imageBytes` for the PNG payloads. Elapsed time covers acceptance through the terminal decision, including recovery if the service restarts. The optional `usage` object contains the latest provider-reported `inputTokens`, `cachedInputTokens`, `outputTokens`, and `reasoningTokens` for the task's thread. A missing or null counter means unavailable. Cumulative snapshots replace earlier values. Cached and reasoning counters are reported separately and should not be added to the input and output totals.

`toolInvocations` counts unique observed provider tool item IDs. Each `toolResponses` entry identifies an item, its kind and the UTF-8 byte size of the available output (null if unavailable). Streaming snapshots are retained on failure or cancellation. A retry with a new operation ID can incur separate usage. Reopening the same task returns the existing receipt.

## Storyboard

Submit JSON to `/api/v1/tasks`. Include the frame rate and available media in
`context.catalog`. For revisions also send `priorStoryboard`,
`scopeShot`, and `adoptedCut` as applicable.

```json
{
  "operationId": "harbor-storyboard-1",
  "type": "storyboard",
  "context": {
    "request": "做一支 6 秒的短片，展示海港并加上标题“周六见”。",
    "targetDurationSeconds": 6,
    "catalog": {
      "target": {"fps": 30, "width": 1920, "height": 1080},
      "recommendedFps": 30,
      "sources": [{"id": "scene:harbor@1", "title": "海港全景", "startFrame": 0, "frames": 180, "fps": 30}],
      "assets": [],
      "styles": []
    }
  }
}
```

A completed task includes the actual model ID and a `result` shaped like this:

```json
{
  "taskId": "task-<uuid>",
  "operationId": "harbor-storyboard-1",
  "status": "completed",
  "model": "<executed-model-id>",
  "result": {
    "summary": "用海港全景交代地点，并显示活动标题。",
    "explicit": false,
    "question": "",
    "preferredStyleIds": [],
    "shots": [
      {
        "id": "opening",
        "description": "海港全景",
        "purpose": "交代活动地点",
        "sourceId": "scene:harbor@1",
        "sourceStartFrame": 0,
        "frames": 180,
        "title": "周六见",
        "startFrame": 60,
        "endFrame": 180,
        "needs": []
      }
    ]
  }
}
```

Relay checks the output structure. The caller checks the result against the production
catalog and timeline before using it.

## Inspect

Submit multipart to `/api/v1/tasks` with a text field named `request`
containing JSON and a separate `image/png` file for each frame's `part`. The
limit is 8 PNGs, 8 MiB each and 24 MiB total per multipart request. JSON is
limited to 64 KiB.

```bash
curl -fsS "$RELAY_URL/api/v1/tasks" \
  -H "Authorization: Bearer $RELAY_API_TOKEN" \
  --form-string 'request={"operationId":"harbor-inspect-1","type":"inspect","context":{"brief":"海港全景","purpose":"交代活动地点","needs":[],"styleReferences":[],"inherited":false,"title":"周六见","frames":[{"frame":0,"expectedAgentTitle":false,"part":"frame_0"},{"frame":90,"expectedAgentTitle":true,"part":"frame_90"}]}}' \
  -F 'frame_0=@frame-0.png;type=image/png' \
  -F 'frame_90=@frame-90.png;type=image/png'
```

```json
{
  "taskId": "task-<uuid>",
  "operationId": "harbor-inspect-1",
  "status": "completed",
  "model": "<executed-model-id>",
  "result": {
    "verdict": "fail",
    "finding": "第 90 帧未显示标题“周六见”。"
  }
}
```

The task can complete successfully with an inspection verdict of `fail`.
