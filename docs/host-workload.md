# Host workload coordination

Each daemon shares one in-memory queue across projects for recognized heavy reviewed commands and managed dependency preparation. Connected requests run against the destination daemon's budget. There is no task migration or change to authorization. Chat, file actions and ordinary shell commands use their existing paths.

The normal target is one slot per four logical CPUs and eight GiB of RAM, bounded to one through four slots. CPU usage of at least 85%, elevated memory pressure, recent macOS swap writes of at least 16 MiB/s or less than eight GiB available on the working volume reduce the target to one job. The first swap reading is a baseline. Resource samples are reused for five seconds. A probe failure or timeout falls back to a hardware budget.

Requests queue in admission order after sampling. Completion, cancellation and failure release capacity. Waiting work gets another sample after five seconds. To leave room for connected RPC timeouts, each request may proceed after six seconds even if the target is full. This is a soft target. Prefix an urgent reviewed command with `NEKO_RUN_NOW=1` to skip waiting. No running job is killed.

Agent launches receive hardware-based parallelism defaults for Cargo, Rayon, CMake, Compose and Vitest when unset. Providers can filter these variables. Only tools honoring these settings will change thread counts. A provider's own shell runs outside the reviewed queue. Managed dependency preparation shares admission but keeps its existing environment.

Call `list_hosts` with `includeResources` set to true to inspect the local daemon's current budget and queue. The delayed and overflow counts are cumulative since daemon start. Standard discovery does not request metrics.

Desktop diagnostics sample Electron process CPU every fifteen seconds. Three consecutive samples at or above eight percent produce one local log per episode with process and surface types, PID, CPU and working set. GPU process CPU does not measure GPU hardware utilization.
