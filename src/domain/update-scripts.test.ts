import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  PUBLIC_RESOLVERS,
  powerShellQuote,
  powerShellScript,
  type ScriptInput,
  shellQuote,
  shellScript,
  updateScripts,
} from "./update-scripts.js";

const INPUT: ScriptInput = {
  baseUrl: "https://dyndns.example.com",
  fqdn: "home.dyndns.example.com",
  username: "home",
  secret: 'it\'s a "secret" $x',
  ipv4: true,
  ipv6: true,
};

/** Only printable ASCII, tabs and line breaks. */
const isPrintableAscii = (text: string) =>
  [...text].every(
    (char) => char === "\t" || char === "\n" || char === "\r" || (char >= " " && char <= "~"),
  );

/** `home:it's a "secret" $x` in base64. */
const AUTHORIZATION = `Basic ${Buffer.from('home:it\'s a "secret" $x').toString("base64")}`;

describe("quoting", () => {
  it("quotes for a POSIX shell", () => {
    expect(shellQuote("plain")).toBe("'plain'");
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });

  it("quotes for PowerShell, including typographic single quotes", () => {
    expect(powerShellQuote("plain")).toBe("'plain'");
    expect(powerShellQuote("it's \u2019x\u2018")).toBe("'it''s \u2019\u2019x\u2018\u2018'");
  });
});

describe("updateScripts", () => {
  it("makes a curl, a wget and a PowerShell script with file names per host", () => {
    expect(updateScripts(INPUT).map(({ tool, filename }) => [tool, filename])).toEqual([
      ["curl", "ddns-update-home.dyndns.example.com.sh"],
      ["wget", "ddns-update-home.dyndns.example.com.sh"],
      ["powershell", "ddns-update-home.dyndns.example.com.ps1"],
    ]);
  });

  it("puts the settings at the top of the shell scripts", () => {
    const curl = shellScript(INPUT, "curl");
    expect(curl).toContain("DDNS_HOST='home.dyndns.example.com'");
    expect(curl).toContain("LOGIN='home'");
    expect(curl).toContain(`PASSWORD='it'\\''s a "secret" $x'`);
    expect(curl).toContain("SERVER_HOST='dyndns.example.com'\nSERVER_PORT=443\nPIN_SERVER=1");
    expect(curl).toContain("UPDATE_URL='https://dyndns.example.com/nic/update'");
    expect(curl).toContain(`RESOLVERS='${PUBLIC_RESOLVERS.join(" ")}'`);
    expect(curl).not.toContain("AUTHORIZATION=");

    const wget = shellScript(INPUT, "wget");
    expect(wget).toContain(`AUTHORIZATION='${AUTHORIZATION}'`);
    expect(wget).toContain("SERVER_SCHEME=https\nSERVER_HOST_HEADER='dyndns.example.com'");
    expect(wget).not.toContain("PASSWORD=");
    expect(wget).not.toContain("$x");
  });

  it("handles a base URL with port, path, plain HTTP or an address", () => {
    const custom = shellScript(
      { ...INPUT, baseUrl: "http://ddns.example.net:8080/dyn/", ipv6: false },
      "wget",
    );
    expect(custom).toContain("SERVER_PORT=8080\nPIN_SERVER=1");
    expect(custom).toContain("UPDATE_URL='http://ddns.example.net:8080/dyn/nic/update'");
    expect(custom).toContain("SERVER_SCHEME=http\nSERVER_HOST_HEADER='ddns.example.net:8080'");
    expect(custom).toContain("UPDATE_PATH='/dyn/nic/update'");
    expect(custom).toContain("UPDATE_IPV4=1\nUPDATE_IPV6=0");

    for (const baseUrl of ["http://192.0.2.1", "http://[2001:db8::1]:8080", "http://localhost"]) {
      expect(shellScript({ ...INPUT, baseUrl }, "curl")).toContain("PIN_SERVER=0");
      expect(powerShellScript({ ...INPUT, baseUrl })).toContain("$PinServer = $false");
    }
    expect(shellScript({ ...INPUT, baseUrl: "http://[2001:db8::1]:8080" }, "curl")).toContain(
      "SERVER_HOST='2001:db8::1'\nSERVER_PORT=8080",
    );
  });

  it("writes a PowerShell script with the settings and the install commands", () => {
    const script = powerShellScript({ ...INPUT, ipv4: false });
    expect(script).toContain("$HostName = 'home.dyndns.example.com'");
    expect(script).toContain(`$Authorization = '${AUTHORIZATION}'`);
    expect(script).toContain("$ServerHost = 'dyndns.example.com'\n$ServerPort = 443");
    expect(script).toContain("$PinServer = $true");
    expect(script).toContain("$UpdateIPv4 = $false\n$UpdateIPv6 = $true");
    expect(script).toContain(
      "C:\\ProgramData\\ddns-manager\\ddns-update-home.dyndns.example.com.ps1",
    );
    expect(script).toContain("icacls C:\\ProgramData\\ddns-manager /inheritance:r");
    expect(script).toContain("-TaskName 'ddns-manager home.dyndns.example.com'");
    expect(script).toContain(`$Resolvers = @('1.1.1.1', '8.8.8.8'`);
    expect(script).not.toContain("$x");
    // Windows PowerShell 5.1 reads files without BOM as ANSI: keep the script ASCII.
    expect(isPrintableAscii(script)).toBe(true);
    expect(script).not.toContain("`");
  });

  it("keeps the shell scripts ASCII and valid for sh", () => {
    for (const tool of ["curl", "wget"] as const) {
      const script = shellScript(INPUT, tool);
      expect(isPrintableAscii(script.replaceAll("\r", "?"))).toBe(true);
      const check = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });
      expect(check.stderr).toBe("");
      expect(check.status).toBe(0);
    }
  });
});

// --- running the shell scripts against stubs ---------------------------------------

/** Tools the scripts use besides the shell, taken from the system. */
const SYSTEM_TOOLS = [
  "awk",
  "cat",
  "date",
  "dirname",
  "grep",
  "mktemp",
  "mv",
  "rm",
  "sed",
  "tail",
  "tr",
  "wc",
];

const STUBS: Record<string, string> = {
  // dig +short ... [-c CLASS] -t TYPE NAME @SERVER: answers from dns/<TYPE NAME SERVER>.
  dig: `#!/bin/sh
echo "dig $*" >> "$STUB_DIR/calls"
next=''; type=''; name=''; server=''
for arg in "$@"; do
  case $next in
    t) type=$arg; next=n; continue ;;
    n) name=$arg; next=''; continue ;;
    c) next=''; continue ;;
  esac
  case $arg in
    -t) next=t ;;
    -c) next=c ;;
    @*) server=$(printf '%s' "$arg" | sed 's/^@//') ;;
  esac
done
if [ -f "$STUB_DIR/dns/$type $name $server" ]; then cat "$STUB_DIR/dns/$type $name $server"; exit 0; fi
echo ';; connection timed out; no servers could be reached'
exit 9
`,
  // nslookup -type=TYPE NAME SERVER: bind-style output from dns/<TYPE NAME SERVER>.
  nslookup: String.raw`#!/bin/sh
echo "nslookup $*" >> "$STUB_DIR/calls"
type=$(printf '%s' "$1" | sed 's/^-type=//')
file="$STUB_DIR/dns/$type $2 $3"
printf 'Server:\t\t%s\nAddress:\t%s#53\n\nNon-authoritative answer:\n' "$3" "$3"
if [ -f "$file" ]; then
  while IFS= read -r answer; do
    if [ "$type" = TXT ]; then printf '%s\ttext = %s\n' "$2" "$answer"; else printf 'Name:\t%s\nAddress: %s\n' "$2" "$answer"; fi
  done < "$file"
  exit 0
fi
echo ';; connection timed out; no servers could be reached'
exit 1
`,
  // curl: the update answer from update/<pin or local>, other URLs from http/<host>.
  curl: `#!/bin/sh
printf 'curl' >> "$STUB_DIR/calls"
for arg in "$@"; do printf ' [%s]' "$arg" >> "$STUB_DIR/calls"; done
echo >> "$STUB_DIR/calls"
case " $* " in
  *" -K - "*) printf 'config: %s\n' "$(cat)" >> "$STUB_DIR/calls" ;;
esac
url=''; pin='local'; previous=''
for arg in "$@"; do
  if [ "$previous" = --resolve ]; then pin=$arg; fi
  previous=$arg; url=$arg
done
case $url in
  *'/nic/update?'*) file="$STUB_DIR/update/$pin" ;;
  *) file="$STUB_DIR/http/$(printf '%s' "$url" | sed 's#^https://##; s#/$##')" ;;
esac
if [ -f "$file" ]; then cat "$file"; exit 0; fi
echo "curl: (7) Failed to connect" >&2
exit 7
`,
  // wget: --version from wget-version; the update answer from wget-update (exit code wget-exit).
  wget: `#!/bin/sh
if [ "$1" = --version ]; then cat "$STUB_DIR/wget-version" 2> /dev/null; exit 0; fi
printf 'wget' >> "$STUB_DIR/calls"
for arg in "$@"; do printf ' [%s]' "$arg" >> "$STUB_DIR/calls"; done
echo >> "$STUB_DIR/calls"
if [ -n "$WGETRC" ]; then printf 'wgetrc: %s\n' "$(cat "$WGETRC")" >> "$STUB_DIR/calls"; fi
url=''
for arg in "$@"; do url=$arg; done
case $url in
  *'/nic/update?'*) file="$STUB_DIR/wget-update" ;;
  *) file="$STUB_DIR/http/$(printf '%s' "$url" | sed 's#^https://##; s#/$##')" ;;
esac
if [ -f "$file" ]; then cat "$file"; fi
if [ -f "$STUB_DIR/wget-exit" ]; then exit "$(cat "$STUB_DIR/wget-exit")"; fi
[ -f "$file" ] || { echo "wget: bad address" >&2; exit 1; }
`,
  // openssl s_client -connect TARGET ...: logs the request, answers from openssl/<TARGET>.
  openssl: String.raw`#!/bin/sh
printf 'openssl' >> "$STUB_DIR/calls"
for arg in "$@"; do printf ' [%s]' "$arg" >> "$STUB_DIR/calls"; done
echo >> "$STUB_DIR/calls"
cat >> "$STUB_DIR/requests"
previous=''; target=''
for arg in "$@"; do
  if [ "$previous" = -connect ]; then target=$arg; fi
  previous=$arg
done
if [ -f "$STUB_DIR/openssl/$target" ]; then
  printf 'HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\n\r\n'
  cat "$STUB_DIR/openssl/$target"
fi
`,
};

interface Sandbox {
  /** Sets what a stub answers. */
  readonly answer: (path: string, content: string) => void;
  readonly run: (
    script: string,
    env?: Record<string, string>,
  ) => { status: number | null; log: string; calls: string[] };
  readonly read: (path: string) => string;
  readonly logfile: string;
}

function sandbox(stubs: readonly string[] = ["dig", "curl"]): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "ddns-script-"));
  const bin = join(root, "bin");
  const stubDir = join(root, "stub");
  mkdirSync(bin);
  for (const dir of ["dns", "http", "update", "openssl"]) {
    mkdirSync(join(stubDir, dir), { recursive: true });
  }
  for (const tool of SYSTEM_TOOLS) {
    const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    symlinkSync(found, join(bin, tool));
  }
  for (const stub of stubs) {
    writeFileSync(join(bin, stub), STUBS[stub] as string);
    chmodSync(join(bin, stub), 0o755);
  }
  const logfile = join(root, "update.log");
  return {
    logfile,
    answer: (path, content) => writeFileSync(join(stubDir, path), content),
    read: (path) => readFileSync(join(stubDir, path), "utf8"),
    run: (script, env = { DDNS_LOGFILE: logfile }) => {
      const file = join(root, "script.sh");
      writeFileSync(file, script);
      const result = spawnSync("/bin/sh", [file], {
        env: { PATH: bin, STUB_DIR: stubDir, ...env },
        encoding: "utf8",
      });
      const calls = join(stubDir, "calls");
      return {
        status: result.status,
        log: existsSync(logfile) ? readFileSync(logfile, "utf8").replace(/^\S+ \S+ /gm, "") : "",
        calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
      };
    },
  };
}

/** Own addresses from OpenDNS, published records at the first resolver. */
function addresses(
  box: Sandbox,
  own: { v4?: string; v6?: string },
  published: { v4?: string; v6?: string },
) {
  if (own.v4 !== undefined) box.answer("dns/A myip.opendns.com 208.67.222.222", `${own.v4}\n`);
  if (own.v6 !== undefined) box.answer("dns/AAAA myip.opendns.com 2620:119:35::35", `${own.v6}\n`);
  if (published.v4 !== undefined) {
    box.answer("dns/A home.dyndns.example.com 1.1.1.1", `${published.v4}\n`);
  }
  if (published.v6 !== undefined) {
    box.answer("dns/AAAA home.dyndns.example.com 1.1.1.1", `${published.v6}\n`);
  }
  box.answer("dns/A dyndns.example.com 1.1.1.1", "198.51.100.5\n");
  box.answer("dns/AAAA dyndns.example.com 1.1.1.1", "2001:db8::5\n");
}

const updateCalls = (calls: string[]) => calls.filter((call) => call.includes("/nic/update?"));

describe("shell script with curl", () => {
  const script = shellScript(INPUT, "curl");

  it("does nothing while the published records match", () => {
    const box = sandbox();
    addresses(box, { v4: "9.9.9.10", v6: "2001:db8::10" }, { v4: "9.9.9.10", v6: "2001:db8::10" });

    const { status, log, calls } = box.run(script);

    expect(status).toBe(0);
    expect(log).toBe("");
    expect(updateCalls(calls)).toEqual([]);
  });

  it("sends both addresses to the server's address from the public resolvers", () => {
    const box = sandbox();
    addresses(box, { v4: "9.9.9.11", v6: "2001:db8::10" }, { v4: "9.9.9.10", v6: "2001:db8::10" });
    box.answer("update/dyndns.example.com:443:198.51.100.5", "good 9.9.9.11,2001:db8::10\n");

    const { status, log, calls } = box.run(script);

    expect(status).toBe(0);
    expect(log).toBe(
      "Address changed: IPv4 9.9.9.10 -> 9.9.9.11;\nUpdated: good 9.9.9.11,2001:db8::10\n",
    );
    expect(calls).toContain(`config: user = "home:it's a \\"secret\\" $x"`);
    expect(updateCalls(calls)).toEqual([
      `curl [-sS] [--max-time] [30] [-A] [ddns-manager-update-script/1 (curl)] [-K] [-] [--resolve] [dyndns.example.com:443:198.51.100.5] [https://dyndns.example.com/nic/update?hostname=home.dyndns.example.com&myipv4=9.9.9.11&myipv6=2001:db8::10]`,
    ]);
  });

  it("falls back to further sources for the own address and further resolvers", () => {
    const box = sandbox();
    box.answer("dns/TXT o-o.myaddr.l.google.com 216.239.32.10", '"9.9.9.12"\n');
    box.answer("dns/TXT whoami.cloudflare 2606:4700:4700::1111", '"2001:db8::12"\n');
    box.answer("dns/A home.dyndns.example.com 8.8.8.8", "9.9.9.12\n");
    box.answer("dns/AAAA home.dyndns.example.com 2620:fe::fe", "2001:db8::12\n");

    const { status, calls } = box.run(script);

    expect(status).toBe(0);
    expect(calls).toContain(
      "dig +short +time=3 +tries=1 -c CH -t TXT whoami.cloudflare @2606:4700:4700::1111",
    );
    expect(updateCalls(calls)).toEqual([]);
  });

  it("asks web services at their public addresses when DNS gives no own address", () => {
    const box = sandbox();
    box.answer("dns/A api.ipify.org 1.1.1.1", "104.26.12.205\n");
    box.answer("http/api.ipify.org", "9.9.9.13\n");
    box.answer("http/ipv6.icanhazip.com", "2001:db8::13\n");
    box.answer("update/local", "good 9.9.9.13,2001:db8::13\n");

    const { status, log, calls } = box.run(
      shellScript({ ...INPUT, baseUrl: "http://localhost:8080" }, "curl"),
    );

    expect(status).toBe(0);
    expect(log).toContain("Address changed: IPv4 none -> 9.9.9.13; IPv6 none -> 2001:db8::13;");
    expect(calls).toContain(
      "curl [-4] [-fsS] [--max-time] [10] [-A] [ddns-manager-update-script/1 (curl)] [--resolve] [api.ipify.org:443:104.26.12.205] [https://api.ipify.org/]",
    );
    expect(calls).toContain(
      "curl [-6] [-fsS] [--max-time] [10] [-A] [ddns-manager-update-script/1 (curl)] [https://ipv6.icanhazip.com/]",
    );
    expect(updateCalls(calls)).toEqual([
      `curl [-sS] [--max-time] [30] [-A] [ddns-manager-update-script/1 (curl)] [-K] [-] [http://localhost:8080/nic/update?hostname=home.dyndns.example.com&myipv4=9.9.9.13&myipv6=2001:db8::13]`,
    ]);
  });

  it("tries the server's IPv6 address and then the local resolver when it cannot connect", () => {
    const box = sandbox();
    addresses(box, { v4: "9.9.9.14" }, {});
    box.answer("update/local", "good 9.9.9.14\n");

    const { status, log, calls } = box.run(script);

    expect(status).toBe(0);
    expect(log).toContain("Updated: good 9.9.9.14");
    expect(
      updateCalls(calls).map((call) => call.match(/--resolve\] \[(.+?)\] \[/)?.[1] ?? "local"),
    ).toEqual([
      "dyndns.example.com:443:198.51.100.5",
      "dyndns.example.com:443:[2001:db8::5]",
      "local",
    ]);
  });

  it("stops at an answer of the server and reports a failure", () => {
    const box = sandbox();
    addresses(box, { v4: "9.9.9.15" }, {});
    box.answer("update/dyndns.example.com:443:198.51.100.5", "badauth\n");

    const { status, log, calls } = box.run(script);

    expect(status).toBe(1);
    expect(log).toContain("Update failed: badauth");
    expect(updateCalls(calls)).toHaveLength(1);
  });

  it("reports the connection error when no attempt reaches the server", () => {
    const box = sandbox();
    addresses(box, { v4: "9.9.9.16" }, {});

    const { status, log } = box.run(script);

    expect(status).toBe(1);
    expect(log).toContain("Update failed: curl: (7) Failed to connect");
  });

  it("reports when no own address can be found, and updates only enabled families", () => {
    const box = sandbox();

    expect(box.run(script)).toMatchObject({
      status: 1,
      log: "No public address found; is the network up?\n",
    });

    const v6only = sandbox();
    addresses(v6only, { v4: "9.9.9.17", v6: "2001:db8::17" }, {});
    v6only.answer("update/dyndns.example.com:443:198.51.100.5", "good 2001:db8::17\n");
    const { calls } = v6only.run(shellScript({ ...INPUT, ipv4: false }, "curl"));
    expect(calls.some((call) => call.includes("myip.opendns.com @208.67.222.222"))).toBe(false);
    expect(updateCalls(calls)[0]).toContain(
      "hostname=home.dyndns.example.com&myipv6=2001:db8::17]",
    );
  });

  it("works with nslookup instead of dig", () => {
    const box = sandbox(["nslookup", "curl"]);
    box.answer("dns/A myip.opendns.com 208.67.222.222", "9.9.9.18\n");
    box.answer("dns/TXT o-o.myaddr.l.google.com 2001:4860:4802:32::a", '"2001:db8::18"\n');
    box.answer("dns/A home.dyndns.example.com 1.1.1.1", "9.9.9.18\n");
    box.answer("dns/AAAA home.dyndns.example.com 1.1.1.1", "2001:db8::18\n");

    const { status, calls } = box.run(script);

    expect(status).toBe(0);
    expect(calls).toContain("nslookup -type=A myip.opendns.com 208.67.222.222");
    expect(calls.some((call) => call.includes("whoami.cloudflare"))).toBe(false);
    expect(updateCalls(calls)).toEqual([]);
  });

  it("keeps working without dig and nslookup, through the local resolver", () => {
    const box = sandbox(["curl"]);
    box.answer("http/api.ipify.org", "9.9.9.19\n");
    box.answer("update/local", "nochg 9.9.9.19\n");

    const { status, log } = box.run(shellScript({ ...INPUT, ipv6: false }, "curl"));

    expect(status).toBe(0);
    expect(log).toContain("Updated: nochg 9.9.9.19");
  });

  it("logs to the home directory by default, else next to the script", () => {
    const box = sandbox();
    const home = mkdtempSync(join(tmpdir(), "ddns-home-"));

    box.run(script, { HOME: home });
    expect(readFileSync(join(home, "ddns-update-home.dyndns.example.com.log"), "utf8")).toContain(
      "No public address found",
    );

    box.run(script, { HOME: join(home, "missing") });
    const beside = join(box.logfile, "..", "ddns-update-home.dyndns.example.com.log");
    expect(readFileSync(beside, "utf8")).toContain("No public address found");
  });

  it("trims a large log to its last 500 lines", () => {
    const box = sandbox();
    addresses(box, { v4: "9.9.9.20" }, { v4: "9.9.9.20" });
    const lines = Array.from(
      { length: 2000 },
      (_, i) => `2026-12-18 09:00:00 old line ${i} ${"x".repeat(80)}`,
    );
    writeFileSync(box.logfile, `${lines.join("\n")}\n`);

    box.run(shellScript({ ...INPUT, ipv6: false }, "curl"));

    const kept = readFileSync(box.logfile, "utf8").trim().split("\n");
    expect(kept).toHaveLength(500);
    expect(kept[0]).toBe(`2026-12-18 09:00:00 old line 1500 ${"x".repeat(80)}`);
  });
});

describe("shell script with wget", () => {
  const script = shellScript(INPUT, "wget");

  it("sends the update with the Authorization header through the local resolver", () => {
    const box = sandbox(["dig", "wget", "openssl"]);
    addresses(box, { v4: "9.9.9.21" }, {});
    box.answer("wget-update", "good 9.9.9.21\n");

    const { status, log, calls } = box.run(script);

    expect(status).toBe(0);
    expect(log).toContain("Updated: good 9.9.9.21");
    expect(updateCalls(calls)).toEqual([
      `wget [-q] [-O] [-] [-T] [30] [-U] [ddns-manager-update-script/1 (wget)] [--header] [Authorization: ${AUTHORIZATION}] [https://dyndns.example.com/nic/update?hostname=home.dyndns.example.com&myipv4=9.9.9.21]`,
    ]);
    expect(calls.some((call) => call.startsWith("openssl"))).toBe(false);
  });

  it("limits GNU wget's retries and keeps the body of error answers", () => {
    const box = sandbox(["dig", "wget"]);
    addresses(box, { v4: "9.9.9.22" }, {});
    box.answer("wget-version", "GNU Wget 1.25.0 built on linux-gnu.\n");
    box.answer("wget-update", "badauth\n");
    box.answer("wget-exit", "6");

    const { status, log, calls } = box.run(script);

    expect(status).toBe(1);
    expect(log).toContain("Update failed: badauth");
    expect(updateCalls(calls)[0]).toContain("[--tries=2] [--content-on-error]");
    expect(updateCalls(calls)[0]).not.toContain("Authorization");
    expect(calls).toContain(`wgetrc: header = Authorization: ${AUTHORIZATION}`);
  });

  it("reaches the server with openssl at its public addresses when wget cannot resolve it", () => {
    const box = sandbox(["dig", "wget", "openssl"]);
    addresses(box, { v4: "9.9.9.23", v6: "2001:db8::23" }, {});
    box.answer("openssl/[2001:db8::5]:443", "good 9.9.9.23,2001:db8::23\n");

    const { status, log, calls } = box.run(script);

    expect(status).toBe(0);
    expect(log).toContain("Updated: good 9.9.9.23,2001:db8::23");
    expect(calls.filter((call) => call.startsWith("openssl"))).toEqual([
      "openssl [s_client] [-quiet] [-connect] [198.51.100.5:443] [-servername] [dyndns.example.com] [-verify_hostname] [dyndns.example.com] [-verify_return_error]",
      "openssl [s_client] [-quiet] [-connect] [[2001:db8::5]:443] [-servername] [dyndns.example.com] [-verify_hostname] [dyndns.example.com] [-verify_return_error]",
    ]);
    expect(box.read("requests")).toContain(
      `GET /nic/update?hostname=home.dyndns.example.com&myipv4=9.9.9.23&myipv6=2001:db8::23 HTTP/1.0\r\nHost: dyndns.example.com\r\nAuthorization: ${AUTHORIZATION}\r\n`,
    );
  });

  it("says that wget got no answer, without openssl or for plain HTTP", () => {
    const box = sandbox(["dig", "wget"]);
    addresses(box, { v4: "9.9.9.24" }, {});
    box.answer("wget-exit", "4");

    expect(box.run(script)).toMatchObject({
      status: 1,
      log: expect.stringContaining("Update failed: no answer from the server (wget exit code 4)"),
    });

    const plain = sandbox(["dig", "wget", "openssl"]);
    addresses(plain, { v4: "9.9.9.24" }, {});
    const { status, log, calls } = plain.run(
      shellScript({ ...INPUT, baseUrl: "http://dyndns.example.com" }, "wget"),
    );
    expect(status).toBe(1);
    expect(log).toContain("Update failed: wget: bad address");
    expect(calls.some((call) => call.startsWith("openssl"))).toBe(false);
  });
});

// --- running the PowerShell script (where pwsh is installed, e.g. on GitHub's runners) ---

const PWSH = spawnSync("sh", ["-c", "command -v pwsh"], { encoding: "utf8" }).stdout.trim();

/** Stands in for the Windows-only Resolve-DnsName: answers from dns/<Type Name Server>. curl.exe is the curl stub (it logs as "curl"). */
const HARNESS = String.raw`param([string]$Script)
function global:Resolve-DnsName {
  [CmdletBinding()]
  param([string]$Name, [string]$Type, [string]$Server, [switch]$DnsOnly, [switch]$NoHostsFile, [switch]$QuickTimeout)
  Add-Content -LiteralPath (Join-Path $env:STUB_DIR 'calls') -Value "Resolve-DnsName $Type $Name $Server"
  $file = Join-Path $env:STUB_DIR "dns/$Type $Name $Server"
  if (-not (Test-Path -LiteralPath $file)) { throw 'DNS server failure' }
  foreach ($answer in Get-Content -LiteralPath $file) {
    if ($Type -eq 'TXT') { [pscustomobject]@{ Name = $Name; Type = 'TXT'; Strings = @($answer) } }
    else { [pscustomobject]@{ Name = $Name; Type = $Type; IPAddress = $answer } }
  }
}
& $Script
exit $LASTEXITCODE
`;

function runPowerShell(
  script: string,
  setup: (answer: (path: string, content: string) => void) => void,
) {
  const root = mkdtempSync(join(tmpdir(), "ddns-ps-"));
  const bin = join(root, "bin");
  const stubDir = join(root, "stub");
  mkdirSync(bin);
  for (const dir of ["dns", "http", "update"]) mkdirSync(join(stubDir, dir), { recursive: true });
  writeFileSync(join(bin, "curl.exe"), STUBS["curl"] as string);
  chmodSync(join(bin, "curl.exe"), 0o755);
  writeFileSync(join(root, "harness.ps1"), HARNESS);
  writeFileSync(join(root, "update.ps1"), script);
  setup((path, content) => writeFileSync(join(stubDir, path), content));
  const result = spawnSync(
    PWSH,
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      join(root, "harness.ps1"),
      "-Script",
      join(root, "update.ps1"),
    ],
    {
      env: { PATH: `${bin}:${join(PWSH, "..")}:/usr/bin:/bin`, STUB_DIR: stubDir, HOME: root },
      encoding: "utf8",
    },
  );
  const logfile = join(root, "home.dyndns.example.com.log");
  const calls = join(stubDir, "calls");
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    log: existsSync(logfile)
      ? readFileSync(logfile, "utf8")
          .replace(/^\uFEFF/, "")
          .replace(/^\S+ \S+ /gm, "")
      : "",
    calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
  };
}

describe.skipIf(PWSH === "")("PowerShell script", { timeout: 30_000 }, () => {
  const script = powerShellScript(INPUT);

  it("does nothing while the published records match", () => {
    const { status, log, calls, output } = runPowerShell(script, (answer) => {
      answer("dns/A myip.opendns.com 208.67.222.222", "9.9.9.10\n");
      answer("dns/AAAA myip.opendns.com 2620:119:35::35", "2001:db8::10\n");
      answer("dns/A home.dyndns.example.com 1.1.1.1", "9.9.9.10\n");
      answer("dns/AAAA home.dyndns.example.com 1.1.1.1", "2001:db8::10\n");
    });

    expect(output).toBe("");
    expect(status).toBe(0);
    expect(log).toBe("");
    expect(updateCalls(calls)).toEqual([]);
  });

  it("sends the update with curl.exe to the server's public addresses, then locally", () => {
    const { status, log, calls } = runPowerShell(script, (answer) => {
      answer("dns/A myip.opendns.com 208.67.222.222", "9.9.9.11\n");
      answer("dns/TXT o-o.myaddr.l.google.com 2001:4860:4802:32::a", "2001:db8::11\n");
      answer("dns/A home.dyndns.example.com 8.8.8.8", "9.9.9.10\n");
      answer("dns/A dyndns.example.com 1.1.1.1", "198.51.100.5\n");
      answer("dns/AAAA dyndns.example.com 1.1.1.1", "2001:db8::5\n");
      answer("update/local", "good 9.9.9.11,2001:db8::11\n");
    });

    expect(status).toBe(0);
    expect(log).toBe(
      "Address changed: IPv4 9.9.9.10 -> 9.9.9.11; IPv6 none -> 2001:db8::11\nUpdated: good 9.9.9.11,2001:db8::11\n",
    );
    expect(calls).toContain(`config: header = "Authorization: ${AUTHORIZATION}"`);
    expect(updateCalls(calls)).toEqual(
      [
        "[--resolve] [dyndns.example.com:443:198.51.100.5] ",
        "[--resolve] [dyndns.example.com:443:[2001:db8::5]] ",
        "",
      ].map(
        (pin) =>
          `curl [-K] [-] [-sS] [--max-time] [30] [-A] [ddns-manager-update-script/1 (powershell)] ${pin}[https://dyndns.example.com/nic/update?hostname=home.dyndns.example.com&myipv4=9.9.9.11&myipv6=2001:db8::11]`,
      ),
    );
  });

  it("finds the own address with web services and stops at an answer of the server", () => {
    const { status, log, calls } = runPowerShell(
      powerShellScript({ ...INPUT, ipv6: false }),
      (answer) => {
        answer("dns/A api.ipify.org 1.1.1.1", "104.26.12.205\n");
        answer("http/api.ipify.org", "9.9.9.12\n");
        answer("dns/A dyndns.example.com 1.1.1.1", "198.51.100.5\n");
        answer("update/dyndns.example.com:443:198.51.100.5", "badauth\n");
      },
    );

    expect(status).toBe(1);
    expect(log).toContain("Update failed: badauth");
    expect(calls).toContain(
      "curl [-sS] [--max-time] [30] [-A] [ddns-manager-update-script/1 (powershell)] [-4] [--resolve] [api.ipify.org:443:104.26.12.205] [https://api.ipify.org/]",
    );
    expect(updateCalls(calls)).toHaveLength(1);
  });

  it("reports when no own address can be found", () => {
    const { status, log } = runPowerShell(script, () => undefined);

    expect(status).toBe(1);
    expect(log).toBe("No public address found; is the network up?\n");
  });
});
