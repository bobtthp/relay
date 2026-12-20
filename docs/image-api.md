# Relay 异步生图 API · v1

调用方后端提交一条文本提示，Relay 通过配置的 Codex 账号异步生成一张图片。沿用现有异步任务查询和取消接口。图片以二进制下载，任务 JSON 只包含元数据。

## 连接与鉴权

- `RELAY_URL` 是 Relay 服务根地址，不含 `/api`。以下路径均相对于该地址。
- 每个请求都要加 `Authorization: Bearer <RELAY_API_TOKEN>`，包括下载。令牌只保存在调用方后端。跨机器部署请使用受信网络上的 HTTPS。
- Relay 服务端设置 `RELAY_API_TOKEN` 后启用。可通过 `RELAY_API_CODEX_ACCOUNT_ID` 指定已登录且支持生图的 Codex 账号，省略时使用默认账号。调用方无需 Relay 主令牌。
- JSON 使用 UTF-8，提交上限 64 KiB，不要压缩请求体。

| 操作 | 方法与路径 | 成功响应 |
| --- | --- | --- |
| 提交 | `POST /api/v1/images/generations` | 202，任务快照 |
| 查询 | `GET /api/v1/tasks/{taskId}` | 200，任务快照 |
| 下载 | `GET /api/v1/tasks/{taskId}/image` | 200，原始图片字节 |
| 取消 | `POST /api/v1/tasks/{taskId}/cancel` | 200，最新任务快照，无请求体 |
| 查询模型 | `GET /api/v1/models` | 200，`items[].model` 为模型 ID |

## 1. 提交

```http
POST /api/v1/images/generations
Authorization: Bearer <RELAY_API_TOKEN>
Content-Type: application/json

{
  "operationId": "harbor-cover-001",
  "prompt": "一张 16:9 的横版插画，清晨的海港，淡蓝色水彩风格，右侧留白，无文字。"
}
```

| 字段 | 类型 | 约束 |
| --- | --- | --- |
| `operationId` | string，必填 | 同一 Relay 实例内跨所有异步任务类型唯一。1–128 个 ASCII 字母、数字、下划线、点或短横线。建议用 UUID。 |
| `prompt` | string，必填 | 去除首尾空白后非空。原文最多 12000 个 UTF-16 代码单元。 |
| `model` | string，可选 | 调用生图工具的 Codex 模型 ID，须来自模型列表，匹配 `^[a-zA-Z0-9._-]{1,100}$`。建议省略。 |

仅接受上述字段。每次生成一张图。比例、构图和画风通过提示词描述，不保证像素尺寸。暂不支持参考图、批量生成、回调、指定项目或自选账号。

首次成功受理返回 HTTP 202。保存 `taskId`，不要把受理当成生图完成。

```json
{
  "taskId": "task-e79fc9db-b28a-4437-b94c-1f2094358fb8",
  "operationId": "harbor-cover-001",
  "status": "running",
  "model": null
}
```

## 2. 查询与下载

建议每 2 秒查询一次，长任务可逐步放宽到 5 秒。状态为 `running` 时继续，`completed`、`failed` 或 `cancelled` 时停止。以下为示意值。可选字段 `startedAt`、`finishedAt` 使用 Unix 毫秒，`requestJsonBytes` 为请求 JSON 的字节数。客户端应忽略未识别的响应字段。

```json
{
  "taskId": "task-e79fc9db-b28a-4437-b94c-1f2094358fb8",
  "operationId": "harbor-cover-001",
  "status": "completed",
  "model": "<实际 Codex 模型 ID>",
  "result": {
    "downloadUrl": "/api/v1/tasks/task-e79fc9db-b28a-4437-b94c-1f2094358fb8/image",
    "mimeType": "image/png",
    "bytes": 1834210,
    "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
  }
}
```

`result.downloadUrl` 为同源相对路径。使用同一服务地址和令牌下载，禁止把令牌转发到其他域。直接以字节读取 HTTP 200 响应，无需 Base64 解码。根据 `mimeType` 设置扩展名，支持 PNG、JPEG、WebP、GIF，单张最大 10 MiB。校验字节数和 SHA-256 小写十六进制摘要，再存入本地素材库。下载失败时重试下载即可。

## 3. 幂等、失败与取消

- 提交超时或响应丢失时，重发**相同的 operationId、prompt 原文和 model**，返回 HTTP 202 及原任务当前状态，不重复生成。改变内容并沿用 ID 会返回 HTTP 409。
- 单次生成最长 5 分钟，同一 Relay 实例最多同时生成两张。超出并发时任务会进入 `failed`，错误码为 `BUSY`。建议调用方在提交前排队。
- 查询可能返回 HTTP 200 及下列失败结果。只有 `retryable: true` 才建议在退避后使用**新的 operationId** 发起新尝试。新尝试可能再次消耗额度。遇到 `IMAGE_LIMIT` 先等待额度恢复。
- 取消运行中任务返回 `cancelled`，取消已结束任务返回原状态。取消不保证退还已使用的额度。Relay 重启时，未完成任务会标为 `RELAY_RESTARTED`。已完成的文件与任务记录保存在服务端任务目录，当前无自动过期策略。

```json
{
  "taskId": "task-e79fc9db-b28a-4437-b94c-1f2094358fb8",
  "operationId": "harbor-cover-001",
  "status": "failed",
  "model": null,
  "error": { "code": "NO_IMAGE", "retryable": false }
}
```

| 错误 | 处理 |
| --- | --- |
| HTTP 400 / 413 / 415 | `INVALID_REQUEST`、`PAYLOAD_TOO_LARGE`、`UNSUPPORTED_ENCODING`，先修正请求 |
| HTTP 401 | `UNAUTHORIZED`，检查 API 令牌 |
| HTTP 404 | `TASK_NOT_FOUND` 或 `IMAGE_NOT_FOUND`，核对任务 ID 及完成状态 |
| HTTP 409 | `OPERATION_CONFLICT`，同一 ID 的请求内容不一致 |
| HTTP 503 | `SERVICE_UNAVAILABLE` 或 `MODELS_UNAVAILABLE`，稍后重试，提交时保留原 ID 和原请求 |
| 任务失败，不自动重试 | `ACCOUNT_NOT_FOUND`、`MODEL_UNAVAILABLE`、`NO_IMAGE` |
| 任务失败，按原因退避 | `BUSY`、`TIMEOUT`、`SHUTDOWN`、`RELAY_RESTARTED`、`IMAGE_LIMIT`、`GENERATION_FAILED`、`INVALID_IMAGE`、`IMAGE_TOO_LARGE`、`EXECUTION_FAILED` |

## 4. 最小联调脚本

需要 Bash、curl 和 jq。预先设置 `RELAY_URL`、`RELAY_API_TOKEN` 和本次请求的 `OPERATION_ID`。重新运行时保留同一个 ID 即可恢复原任务。

```bash
set -euo pipefail
base="${RELAY_URL%/}/api/v1"
auth="Authorization: Bearer ${RELAY_API_TOKEN:?}"
body=$(jq -nc --arg id "${OPERATION_ID:?}" '{operationId:$id,prompt:"清晨的海港，横版水彩插画，无文字"}')
task=$(curl -fsS -H "$auth" -H 'Content-Type: application/json' -d "$body" "$base/images/generations")
id=$(jq -er '.taskId' <<<"$task")
for ((i=0; i<180; i++)); do
  case "$(jq -r '.status' <<<"$task")" in
    completed)
      curl -fsS -H "$auth" "$base/tasks/$id/image" -o "$id.image"
      jq '.result' <<<"$task"
      exit 0 ;;
    failed|cancelled) jq . <<<"$task" >&2; exit 1 ;;
    running) sleep 2 ;;
    *) exit 1 ;;
  esac
  task=$(curl -fsS -H "$auth" "$base/tasks/$id")
done
echo "查询超时，请保留 $id 继续查询" >&2
exit 1
```
