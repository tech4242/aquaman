#!/bin/bash
# Runs inside the container, as root. The cases of scripts/e2e-polkit.sh: aquaman's
# own polkit code (driver.cjs, and the bundled CLI where Node is new enough) against
# the polkit this distribution ships. Users: alice (password correct-horse), bob.
T=/t
DRIVER="node $T/driver.cjs"
CLI="node /opt/aquaman/packages/proxy/dist/cli/index.mjs"
POLICY=/usr/share/polkit-1/actions/sh.aquaman.policy
pass=0; fail=0
check() { # name, wanted substring, got
  if [[ "$3" == *"$2"* ]]; then echo "ok    $1"; pass=$((pass + 1)); else echo "FAIL  $1"; echo "      wanted: $2"; echo "      got:    $3"; fail=$((fail + 1)); fi
}
refuse() { # name, substring that must not be there, got
  if [[ "$3" != *"$2"* ]]; then echo "ok    $1"; pass=$((pass + 1)); else echo "FAIL  $1"; echo "      must not hold: $2"; echo "      got:           $3"; fail=$((fail + 1)); fi
}
as() { local user=$1; shift; su "$user" -c "$*" 2>&1; }

# The daemon's stand-in checks itself after a pause, and something else answers in that time.
# usage: with_agent <user> <agent's user> <agent command, {pid} is the process to answer for, or "-"> <seconds> <action> details...
with_agent() {
  local user=$1 agent_user=$2 agent=$3 secs=$4; shift 4
  local out; out=$(mktemp); chmod 666 "$out"
  su "$user" -c "$DRIVER approve $1 $secs --delay 2500 ${*:2}" >"$out" 2>&1 &
  local d=$!
  for _ in $(seq 1 30); do grep -q '^PID ' "$out" && break; sleep 0.1; done
  local pid; pid=$(awk '/^PID /{print $2}' "$out")
  local a=""
  if [ "$agent" != "-" ]; then su "$agent_user" -c "${agent//\{pid\}/$pid}" >/dev/null 2>&1 & a=$!; fi
  wait $d
  grep '^RESULT' "$out"
  [ -n "$a" ] && kill $a 2>/dev/null
  pkill -f 'driver.cjs agent' 2>/dev/null; pkill pkttyagent 2>/dev/null; pkill -f attacker-agent 2>/dev/null
}
TTY_AGENT() { echo "$T/answer.exp $1 $DRIVER agent {pid}"; }
ATTACKER() { echo "python3 $T/attacker-agent.py {pid} $1"; }

echo "== polkit $(pkcheck --version | awk '{print $NF}'), node $(node --version)"

echo "-- without the policy file"
[ -e $POLICY ] && mv $POLICY /root/sh.aquaman.policy.aside; sleep 1
check "status says approval by password is not set up" 'not set up on this machine' "$(as alice $DRIVER status)"
check "an approval is refused with the root step, and nobody is asked" 'sudo aquaman polkit install' "$(with_agent alice alice - 5 hand-out ref=aquaman://github/token)"

echo "-- with the policy file, for alice"
$DRIVER policy alice > $POLICY; chmod 644 $POLICY; sleep 1
check "alice: ready" '{"ready":true}' "$(as alice $DRIVER status)"
check "bob, whom the file does not name: not ready" 'does not name your user' "$(as bob $DRIVER status)"
check "no agent: nobody can be asked" 'nowhere to ask for your password' "$(with_agent alice alice - 5 hand-out ref=aquaman://github/token)"
check "a name with markup is not passed on" 'cannot be shown as they are' "$(as alice $DRIVER approve hand-out 5 "'ref=<b>x</b>'")"
check "a bus address in the caller's environment is not used" '{"ready":true}' "$(su alice -c "DBUS_SYSTEM_BUS_ADDRESS=unix:path=/nonexistent $DRIVER status" 2>&1)"

echo "-- a command's terminal as the agent for the daemon's process"
check "right password: approved" '"outcome":"approved"' "$(with_agent alice alice "$(TTY_AGENT correct-horse)" 20 hand-out ref=aquaman://github/token)"
check "wrong password: declined" '"outcome":"declined"' "$(with_agent alice alice "$(TTY_AGENT wrong-password)" 20 route ref=aquaman://stripe/secret_key)"
check "nobody answers: timeout, and the check is stopped" '"outcome":"timeout"' "$(with_agent alice alice "$(TTY_AGENT __NONE__)" 4 service service=npm to=https://registry.example.com)"
check "cancelled: declined" '"outcome":"declined"' "$(with_agent alice alice "$(TTY_AGENT __INT__)" 20 login-item run=/usr/bin/node config=default)"

echo "-- a command asking on its own terminal (audit accept)"
check "right password: approved" '"outcome":"approved"' "$(as alice $T/answer.exp correct-horse $DRIVER approve audit-accept 20 --internal log=42)"
check "the prompt says how many entries the log holds" 'as it is now, 42 entries' "$(as alice $T/answer.exp correct-horse $DRIVER approve audit-accept 20 --internal log=42)"
check "wrong password: declined" '"outcome":"declined"' "$(as alice $T/answer.exp nope $DRIVER approve audit-accept 20 --internal log=42)"

check "the prompt names the agent that gets access back" 'let Hermes use your stored keys again' "$(as alice $T/answer.exp correct-horse $DRIVER approve agent-on 20 --internal agent=Hermes)"
check "the prompt names the vault that is added" 'use Bitwarden as well' "$(as alice $T/answer.exp correct-horse $DRIVER approve vault-add 20 --internal vault=Bitwarden)"

echo "-- a program running as the user, as the agent"
for mode in lie respond respond1; do
  refuse "an agent that answers without the password ($mode) gets no approval" '"outcome":"approved"' "$(with_agent alice alice "$(ATTACKER $mode)" 8 hand-out ref=aquaman://github/token)"
done
check "an agent that dismisses the question: declined, never approved" '"outcome":"declined"' "$(with_agent alice alice "$(ATTACKER dismiss)" 8 hand-out ref=aquaman://github/token)"
refuse "another user's agent cannot answer for alice's process" '"outcome":"approved"' "$(with_agent alice bob "$(ATTACKER lie)" 6 hand-out ref=aquaman://github/token)"

if [ -d /etc/polkit-1/rules.d ] && ! pkcheck --version | grep -q '0\.105'; then
  echo "-- a rule that grants without a password"
  echo 'polkit.addRule(function(a, s) { if (a.id.indexOf("sh.aquaman.") == 0) return polkit.Result.YES; });' > /etc/polkit-1/rules.d/99-aquaman-test.rules; sleep 1
  check "the approval is refused: it would prove nothing" 'grants this without your password' "$(with_agent alice alice - 5 hand-out ref=aquaman://github/token)"
  check "status says so" 'grants aquaman approvals without your password' "$(as alice $DRIVER status)"
  mv /etc/polkit-1/rules.d/99-aquaman-test.rules /root/99-aquaman-test.rules.aside; sleep 1
fi

if node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)'; then
  echo "-- aquaman polkit install, status, uninstall"
  $CLI polkit uninstall --user alice >/dev/null 2>&1; sleep 1
  check "as the user: refused, with the sudo command" 'needs root. Nothing was changed.' "$(as alice $CLI polkit install)"
  check "as root with no user named: refused" 'Say which user' "$($CLI polkit install 2>&1)"
  check "a user that does not exist: refused" 'There is no user' "$($CLI polkit install --user nobody-here 2>&1)"
  check "as root for alice: written" 'Approvals by password are set up for: alice' "$($CLI polkit install --user alice 2>&1)"
  check "the file is root's, 0644" '-rw-r--r--' "$(ls -l $POLICY)"; sleep 1
  check "alice: ready" 'Ready:' "$(as alice $CLI polkit status)"
  check "a second user is added beside the first" 'alice, bob' "$($CLI polkit install --user bob 2>&1)"; sleep 1
  check "bob: ready" 'Ready:' "$(as bob $CLI polkit status)"
  check "bob taken out, alice kept" 'still set up for: alice' "$($CLI polkit uninstall --user bob 2>&1)"; sleep 1
  check "bob: not ready" 'Not ready' "$(as bob $CLI polkit status)"

  echo "-- a real daemon and a real request"
  dir=$(su alice -c 'mktemp -d /tmp/aq.XXXXXX')
  E="AQUAMAN_CONFIG_DIR=$dir AQUAMAN_ENCRYPTION_PASSWORD=test-password-0123456789"
  su alice -c "printf 'credentials:\n  backend: encrypted-file\n' > $dir/config.yaml; printf 'ghp_value_one' | $E $CLI credentials add github token >/dev/null 2>&1; printf 'glpat-value-two' | $E $CLI credentials add gitlab token >/dev/null 2>&1"
  su alice -c "$E $CLI daemon >$dir/daemon.out 2>&1" &
  for _ in $(seq 1 60); do [ -S "$dir/proxy.sock" ] && break; sleep 0.2; done
  check "doctor: approvals ask for the password" 'Approvals ask for your account password through polkit' "$(as alice "$E $CLI doctor")"
  refuse "before approval the value is not handed out" 'ghp_value_one' "$(as alice "$E $CLI get aquaman://github/token")"
  got=$(su alice -c "$E $CLI request aquaman://github/token --timeout 10 </dev/null" 2>&1)
  check "without a terminal and without a desktop agent: pending, with the step" 'pending: aquaman://github/token' "$got"
  refuse "and no typed yes is offered" 'Type yes' "$got"
  got=$(as alice "$E $T/answer.exp correct-horse $CLI request aquaman://github/token --timeout 20")
  check "at a terminal the prompt names the reference" 'binds aquaman://github/token be given its value' "$got"
  check "right password: approved, exit 0" 'exit=0' "$got"
  check "the value is then handed out" 'ghp_value_one' "$(as alice "$E $CLI get aquaman://github/token")"
  got=$(as alice "$E $T/answer.exp wrong-password $CLI request aquaman://gitlab/token --timeout 20")
  check "wrong password: declined, exit 2" 'exit=2' "$got"
  refuse "and that value stays out of reach" 'glpat-value-two' "$(as alice "$E $CLI get aquaman://gitlab/token")"
  check "both decisions are in the audit log" 'declined: gitlab/token' "$(as alice "$E $CLI audit tail -n 6")"
  as alice "$E $CLI stop" >/dev/null
fi

[ -e /root/sh.aquaman.policy.aside ] && [ ! -e $POLICY ] && mv /root/sh.aquaman.policy.aside $POLICY
echo "== $pass passed, $fail failed"
[ "$fail" -eq 0 ]
