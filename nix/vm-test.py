# NixOS VM Machine Test Script for CollabCanvas
# Exercises real systemd SIGKILL, SQLite WAL crash recovery, iptables partition, and tc netem loss.

start_all()
server.wait_for_unit("collab-canvas.service")
server.wait_for_open_port(3000)

# 1. Verify health & Futamura WASM engine
client.succeed("curl -sf http://server:3000/health | grep canvas_engine.wasm")

# 2. Register user, create AI login form, and verify durable persistence across SIGKILL
token = client.succeed(
    "curl -sf -X POST http://server:3000/api/auth/register "
    "-H 'Content-Type: application/json' "
    "-d '{\"username\":\"vmuser\",\"password\":\"vmpass123\",\"displayName\":\"VM User\"}' "
    "| node -e \"console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).token)\""
).strip()

client.succeed(
    f"curl -sf -X POST http://server:3000/api/rooms/vmroom/ai "
    f"-H 'Content-Type: application/json' -H 'Authorization: Bearer {token}' "
    f"-d '{{\"prompt\":\"Create a login form\"}}' | grep 'Sign In'"
)

# 3. Hard SIGKILL the server process and verify systemd restarts it with full SQLite state intact
server.succeed("systemctl kill -s KILL collab-canvas.service")
server.wait_for_unit("collab-canvas.service")
server.wait_for_open_port(3000)
client.succeed(
    f"curl -sf http://server:3000/api/rooms/vmroom/state "
    f"-H 'Authorization: Bearer {token}' | grep 'Sign In'"
)

# 4. Simulate network partition via iptables DROP, then heal and confirm recovery
server.succeed("iptables -I INPUT -s client -p tcp --dport 3000 -j DROP")
client.fail("curl -sf --max-time 2 http://server:3000/health")
server.succeed("iptables -D INPUT -s client -p tcp --dport 3000 -j DROP")
client.succeed("curl -sf http://server:3000/health | grep canvas_engine.wasm")

# 5. Simulate degraded network (60ms delay, 10% packet loss) via tc netem
server.succeed("tc qdisc add dev eth1 root netem delay 60ms loss 10%")
client.succeed(
    f"curl -sf -X POST http://server:3000/api/rooms/vmroom/ai "
    f"-H 'Content-Type: application/json' -H 'Authorization: Bearer {token}' "
    f"-d '{{\"prompt\":\"Create a grid of 3x3 squares\"}}' | grep 'grid'"
)
server.succeed("tc qdisc del dev eth1 root netem")
