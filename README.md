# LINE Broadcast Message
Because the LINE Notify service is deprecated on 2025-03-31, this action use [LINE Broadcast Message](https://developers.line.biz/en/reference/messaging-api/#send-broadcast-message) instead of LINE Notify.

## Usage
```yml
- uses: NickCity/line-broadcast-message@v2.0.0
  with:
    channel_access_token: ${{ secrets.LINE_CHANNEL_ACCESS_TOKEN }}
    message: some message
```

`channel_access_token` and `message` are required and must be non-empty. Empty values fail locally before any request is sent. The token is masked in logs. Store it as a GitHub Actions secret; [revoke](https://developers.line.biz/en/docs/basics/channel-access-token/) it immediately if it leaks.

### Optional inputs

| Input | Default | Description |
| --- | --- | --- |
| `retry_key` | _(generated UUID)_ | Hex UUID sent as `X-Line-Retry-Key`. A new key is generated for each action execution and reused across internal retries of that execution. To deduplicate **workflow re-runs**, pass a stable UUID yourself. Do not share one key across matrix jobs or repeated steps in the same job. |
| `timeout_ms` | `30000` | Per-request timeout in milliseconds. |

### Outputs

| Output | Description |
| --- | --- |
| `request_id` | `X-Line-Request-Id` from the last LINE response |
| `accepted_request_id` | `X-Line-Accepted-Request-Id` when LINE returns HTTP 409 for an already-accepted retry key |

### Retries

The action always sends `X-Line-Retry-Key` and retries **transient** failures only (HTTP 5xx, timeouts, and network errors), up to 3 attempts with exponential backoff (1s, then 2s). HTTP 429 and other 4xx responses are not retried. HTTP 409 on a reused retry key is treated as success (the original request was already accepted). Failures include the HTTP status, LINE `message`/`details`, and request id.

## Example
See [example.yml](.github/workflows/example.yml)
