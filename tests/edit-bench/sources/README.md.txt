# Relay

Relay forwards webhook deliveries to internal services and retries the ones that fail.

## Install

Download the binary for your platform from the releases page and put it on your PATH.
Relay needs no runtime dependencies.

## Configure

Relay reads `relay.toml` from the working directory. The file has one section per route:

```toml
[route.billing]
url = "http://billing.internal/hooks"
retries = 3
timeout = "10s"
```

- `url` is where deliveries go.
- `retries` is how many times a failed delivery is sent again.
- `timeout` bounds each attempt.

## Run

Start Relay with `relay serve`. It listens on port 7000 unless `--port` says otherwise.
Logs go to standard error.

## Retry policy

A delivery fails when the service answers with a 5xx status or does not answer in time.
Relay waits 1 second before the first retry and doubles the wait each time.
After the last retry the delivery goes to the dead letter queue.

## License

Relay is released under the MIT license.
