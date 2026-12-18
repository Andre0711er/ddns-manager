/**
 * Update scripts for a host: a POSIX shell script with curl or wget, and a
 * PowerShell script for Windows. They run from cron or the Windows task
 * scheduler and only send an update when the public address differs from the
 * published record.
 *
 * They must work without a local DNS resolver (e.g. when it runs on the server
 * being updated, or behind a VPN that is down): names are looked up at public
 * DNS servers given by address, the own address comes from DNS servers that
 * answer with the caller's address, and HTTP requests go to the address found
 * that way (curl `--resolve`, `openssl s_client` as wget's fallback). Every
 * step has fallbacks; the local resolver is only the last resort.
 *
 * The templates are `String.raw`, so backslashes are literal; shell `${…}` and
 * PowerShell backticks are avoided because they clash with template literals.
 */

export type ScriptTool = "curl" | "wget" | "powershell";

export interface ScriptInput {
  /** Public base URL of the service, e.g. `https://dyndns.example.com`. */
  readonly baseUrl: string;
  readonly fqdn: string;
  readonly username: string;
  readonly secret: string;
  readonly ipv4: boolean;
  readonly ipv6: boolean;
}

export interface UpdateScript {
  readonly tool: ScriptTool;
  readonly filename: string;
  readonly content: string;
}

/** Public recursive resolvers, tried in this order (IPv4 first, it works in more networks). */
export const PUBLIC_RESOLVERS = [
  "1.1.1.1",
  "8.8.8.8",
  "9.9.9.9",
  "208.67.222.222",
  "2606:4700:4700::1111",
  "2001:4860:4860::8888",
  "2620:fe::fe",
] as const;

const USER_AGENT = "ddns-manager-update-script/1";

/** Quotes a value for a POSIX shell. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Quotes a value as a single-quoted PowerShell string. */
export function powerShellQuote(value: string): string {
  return `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, (quote) => quote + quote)}'`;
}

interface Target {
  readonly scheme: "http" | "https";
  readonly host: string;
  /** `Host` header: the host plus a non-default port. */
  readonly hostHeader: string;
  readonly port: number;
  readonly updateUrl: string;
  readonly updatePath: string;
  /** Whether the host must be looked up (not an address or localhost). */
  readonly pin: boolean;
}

function target(baseUrl: string): Target {
  const url = new URL(baseUrl);
  const scheme = url.protocol === "http:" ? "http" : "https";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const updatePath = `${url.pathname.replace(/\/+$/, "")}/nic/update`;
  return {
    scheme,
    host,
    hostHeader: url.host,
    port: url.port === "" ? (scheme === "https" ? 443 : 80) : Number(url.port),
    updateUrl: `${url.origin}${updatePath}`,
    updatePath,
    pin: host !== "localhost" && !/^[0-9.]+$/.test(host) && !host.includes(":"),
  };
}

function basicAuthorization(username: string, secret: string): string {
  return `Basic ${Buffer.from(`${username}:${secret}`, "utf8").toString("base64")}`;
}

/** File name stem for a host, e.g. `ddns-update-home.dyndns.example.com`. */
function stem(fqdn: string): string {
  return `ddns-update-${fqdn}`;
}

export function updateScripts(input: ScriptInput): UpdateScript[] {
  return [
    { tool: "curl", filename: `${stem(input.fqdn)}.sh`, content: shellScript(input, "curl") },
    { tool: "wget", filename: `${stem(input.fqdn)}.sh`, content: shellScript(input, "wget") },
    { tool: "powershell", filename: `${stem(input.fqdn)}.ps1`, content: powerShellScript(input) },
  ];
}

// --- POSIX shell (curl or wget) ---------------------------------------------------

export function shellScript(input: ScriptInput, tool: "curl" | "wget"): string {
  const t = target(input.baseUrl);
  const file = `${stem(input.fqdn)}.sh`;
  const credentials =
    tool === "curl"
      ? `LOGIN=${shellQuote(input.username)}
PASSWORD=${shellQuote(input.secret)}`
      : `# HTTP Basic credentials of the update username ${shellQuote(input.username)} (base64, not encrypted).
AUTHORIZATION=${shellQuote(basicAuthorization(input.username, input.secret))}`;
  const needs =
    tool === "curl"
      ? "curl, and dig or nslookup"
      : "wget, and dig or nslookup; openssl for the fallback without a local resolver";
  return String.raw`#!/bin/sh
# ddns-manager update script for ${input.fqdn} (${tool})
#
# Sends an update when the public IPv4 or IPv6 address differs from the
# published DNS record, and logs every change. It does not need a local DNS
# resolver: names are looked up at public DNS servers given by address, and the
# update server is reached at the address found there.
#
# Needs: a POSIX shell, ${needs}
# (packages dnsutils, bind-tools, bind-utils or busybox).
#
# Install (as the user that runs it):
#   install -m 700 ${file} /usr/local/bin/${file}
#   crontab -e    and add:    */5 * * * * /usr/local/bin/${file}
#
# The log goes to ${file.replace(/\.sh$/, ".log")} in the home directory of the
# user that runs it (DDNS_LOGFILE overrides). The file contains the update
# secret: keep it readable for its owner only.${
    tool === "wget"
      ? `
# GNU wget gets the credentials from a private wgetrc; BusyBox wget can only take
# them on its command line, where other local users can see them in the process
# list. On shared systems, prefer the curl script.`
      : ""
  }

DDNS_HOST=${shellQuote(input.fqdn)}
${credentials}
SERVER_HOST=${shellQuote(t.host)}
SERVER_PORT=${t.port}
PIN_SERVER=${t.pin ? 1 : 0}
UPDATE_URL=${shellQuote(t.updateUrl)}
${
  tool === "wget"
    ? `SERVER_SCHEME=${t.scheme}
SERVER_HOST_HEADER=${shellQuote(t.hostHeader)}
UPDATE_PATH=${shellQuote(t.updatePath)}
`
    : ""
}UPDATE_IPV4=${input.ipv4 ? 1 : 0}
UPDATE_IPV6=${input.ipv6 ? 1 : 0}
# Not in /tmp: other users could put a symlink there under this name.
LOG_DIR=$HOME
if [ -z "$LOG_DIR" ] || [ ! -d "$LOG_DIR" ]; then LOG_DIR=$(dirname "$0"); fi
LOGFILE="$LOG_DIR/${file.replace(/\.sh$/, ".log")}"
if [ -n "$DDNS_LOGFILE" ]; then LOGFILE=$DDNS_LOGFILE; fi

# Public DNS servers, by address, tried in this order.
RESOLVERS='${PUBLIC_RESOLVERS.join(" ")}'
TIMEOUT=10
USER_AGENT='${USER_AGENT} (${tool})'

set -f
umask 077

log() {
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOGFILE"
}

# Keeps the log small: the last 500 lines once it is over 100 KB.
trim_log() {
  if [ -f "$LOGFILE" ] && [ "$(wc -c < "$LOGFILE")" -gt 102400 ]; then
    tail -n 500 "$LOGFILE" > "$LOGFILE.tmp" && mv "$LOGFILE.tmp" "$LOGFILE"
  fi
}

is_ip() { # FAMILY TEXT
  if [ "$1" = 4 ]; then
    printf '%s\n' "$2" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$'
  else
    printf '%s\n' "$2" | grep -Eq '^[0-9A-Fa-f]{0,4}(:[0-9A-Fa-f]{0,4}){2,7}$'
  fi
}

# Prints the first line of standard input that is an address of FAMILY.
first_ip() { # FAMILY
  while IFS= read -r candidate; do
    candidate=$(printf '%s' "$candidate" | tr -d '"\r ')
    if is_ip "$1" "$candidate"; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

# Asks one DNS server directly; prints the answers, one per line.
dns_query() { # TYPE NAME SERVER [CLASS]
  if command -v dig > /dev/null 2>&1; then
    if [ -n "$4" ]; then
      dig +short +time=3 +tries=1 -c "$4" -t "$1" "$2" "@$3" 2> /dev/null
    else
      dig +short +time=3 +tries=1 -t "$1" "$2" "@$3" 2> /dev/null
    fi
  elif command -v nslookup > /dev/null 2>&1 && [ -z "$4" ]; then
    nslookup -type="$1" "$2" "$3" 2> /dev/null | awk '
      /^Name:/ { answer = 1; next }
      answer && /^Address/ { sub(/^Address[^:]*:[ \t]*/, ""); print; next }
      /text = / { sub(/.*text = /, ""); print }
      / has (AAAA )?address / { print $NF }'
  fi
}

# Looks NAME up at the public DNS servers; prints the first address found.
lookup() { # A|AAAA NAME
  lookup_family=4
  if [ "$1" = AAAA ]; then lookup_family=6; fi
  for lookup_server in $RESOLVERS; do
    if lookup_answer=$(dns_query "$1" "$2" "$lookup_server" | first_ip "$lookup_family"); then
      printf '%s\n' "$lookup_answer"
      return 0
    fi
  done
  return 1
}

${tool === "curl" ? curlFunctions() : wgetFunctions()}

# The own public address: from DNS servers that answer with the caller's
# address (no lookup needed), then from web services.
public_ip() { # FAMILY
  if [ "$1" = 4 ]; then
    dns_query A myip.opendns.com 208.67.222.222 | first_ip 4 && return 0
    dns_query TXT o-o.myaddr.l.google.com 216.239.32.10 | first_ip 4 && return 0
    dns_query TXT whoami.cloudflare 1.1.1.1 CH | first_ip 4 && return 0
    http_get 4 api.ipify.org | first_ip 4 && return 0
    http_get 4 ipv4.icanhazip.com | first_ip 4 && return 0
  else
    dns_query AAAA myip.opendns.com 2620:119:35::35 | first_ip 6 && return 0
    dns_query TXT o-o.myaddr.l.google.com 2001:4860:4802:32::a | first_ip 6 && return 0
    dns_query TXT whoami.cloudflare 2606:4700:4700::1111 CH | first_ip 6 && return 0
    http_get 6 api6.ipify.org | first_ip 6 && return 0
    http_get 6 ipv6.icanhazip.com | first_ip 6 && return 0
  fi
  return 1
}

# Whether REPLY is an answer of the update API (not a connection error).
is_answer() {
  printf '%s\n' "$1" | grep -Eq '^(good|nochg|nohost|badauth|notfqdn|numhost|abuse|badrequest|911|dnserr|badagent)( |$)'
}

# Whether every line of REPLY reports success.
is_success() {
  ! printf '%s\n' "$1" | grep -Evq '^(good|nochg)( |$)'
}

if ! command -v dig > /dev/null 2>&1 && ! command -v nslookup > /dev/null 2>&1; then
  echo "neither dig nor nslookup is installed: names are looked up with the local resolver" >&2
fi

trim_log
query=''
changes=''
for family in 4 6; do
  if [ "$family" = 4 ]; then enabled=$UPDATE_IPV4; type=A; param=myipv4; else enabled=$UPDATE_IPV6; type=AAAA; param=myipv6; fi
  if [ "$enabled" = 1 ] && current=$(public_ip "$family"); then
    published=$(lookup "$type" "$DDNS_HOST") || published='none'
    if [ "$current" != "$published" ]; then
      changes="$changes IPv$family $published -> $current;"
    fi
    query="$query&$param=$current"
  fi
done

if [ -z "$query" ]; then
  log "No public address found; is the network up?"
  exit 1
fi
if [ -z "$changes" ]; then
  exit 0
fi

log "Address changed:$changes"
if reply=$(send_update "hostname=$DDNS_HOST$query"); then
  log "Updated: $(printf '%s' "$reply" | tr '\n' ' ')"
  exit 0
fi
log "Update failed: $(printf '%s' "$reply" | tr '\n' ' ')"
exit 1
`;
}

function curlFunctions(): string {
  return String.raw`# GET https://HOST/ over FAMILY, at the address the public DNS servers know.
http_get() { # FAMILY HOST
  if [ "$1" = 4 ]; then pin_address=$(lookup A "$2"); else pin_address=$(lookup AAAA "$2"); fi
  if [ -n "$pin_address" ]; then
    if [ "$1" = 6 ]; then pin_address="[$pin_address]"; fi
    curl "-$1" -fsS --max-time "$TIMEOUT" -A "$USER_AGENT" --resolve "$2:443:$pin_address" "https://$2/" 2> /dev/null
  else
    curl "-$1" -fsS --max-time "$TIMEOUT" -A "$USER_AGENT" "https://$2/" 2> /dev/null
  fi
}

# The credentials as curl configuration, read from standard input (-K -), so
# they do not show up in the process list.
curl_config() {
  printf 'user = "%s"\n' "$(printf '%s' "$LOGIN:$PASSWORD" | sed 's/[\\"]/\\&/g')"
}

# Sends the update: to the server's IPv4 address, then its IPv6 address (both
# from the public DNS servers), and last through the local resolver.
send_update() { # QUERY
  last_reply=''
  for attempt in 4 6 local; do
    pin=''
    if [ "$attempt" != local ]; then
      [ "$PIN_SERVER" = 1 ] || continue
      if [ "$attempt" = 4 ]; then
        server_address=$(lookup A "$SERVER_HOST") || continue
        pin="$SERVER_HOST:$SERVER_PORT:$server_address"
      else
        server_address=$(lookup AAAA "$SERVER_HOST") || continue
        pin="$SERVER_HOST:$SERVER_PORT:[$server_address]"
      fi
    fi
    if [ -n "$pin" ]; then
      reply=$(curl_config | curl -sS --max-time 30 -A "$USER_AGENT" -K - --resolve "$pin" "$UPDATE_URL?$1" 2>&1)
    else
      reply=$(curl_config | curl -sS --max-time 30 -A "$USER_AGENT" -K - "$UPDATE_URL?$1" 2>&1)
    fi
    if is_answer "$reply"; then
      printf '%s\n' "$reply"
      is_success "$reply"
      return
    fi
    last_reply=$reply
  done
  printf '%s\n' "$last_reply"
  return 1
}`;
}

function wgetFunctions(): string {
  return String.raw`# GNU wget retries 20 times by default and drops error bodies; BusyBox wget
# knows neither option.
WGET_OPTIONS=''
WGET_GNU=0
if wget --version 2> /dev/null | grep -q 'GNU Wget'; then
  WGET_OPTIONS='--tries=2 --content-on-error'
  WGET_GNU=1
fi

# GET https://HOST/ (the host name decides the address family). wget cannot be
# told an address, so this uses the local resolver.
http_get() { # FAMILY HOST
  # shellcheck disable=SC2086 # WGET_OPTIONS holds several options
  wget -q -O - -T "$TIMEOUT" -U "$USER_AGENT" $WGET_OPTIONS "https://$2/" 2> /dev/null
}

# HTTPS request with openssl to ADDRESS, verifying the certificate for the
# server's name: works without a local resolver.
openssl_get() { # ADDRESS PATH
  case $1 in
    *:*) connect_to="[$1]:$SERVER_PORT" ;;
    *) connect_to="$1:$SERVER_PORT" ;;
  esac
  printf 'GET %s HTTP/1.0\r\nHost: %s\r\nAuthorization: %s\r\nUser-Agent: %s\r\n\r\n' \
    "$2" "$SERVER_HOST_HEADER" "$AUTHORIZATION" "$USER_AGENT" |
    openssl s_client -quiet -connect "$connect_to" -servername "$SERVER_HOST" \
      -verify_hostname "$SERVER_HOST" -verify_return_error 2> /dev/null |
    tr -d '\r' | sed '1,/^$/d'
}

# Sends the update through the local resolver, then (HTTPS only) with openssl
# to the server's IPv4 and IPv6 addresses from the public DNS servers.
send_update() { # QUERY
  wget_status=0
  if [ "$WGET_GNU" = 1 ] && wgetrc=$(mktemp 2> /dev/null); then
    # GNU wget: the header from a private wgetrc, not the command line.
    printf 'header = Authorization: %s\n' "$AUTHORIZATION" > "$wgetrc"
    # shellcheck disable=SC2086 # WGET_OPTIONS holds several options
    reply=$(WGETRC=$wgetrc wget -q -O - -T 30 -U "$USER_AGENT" $WGET_OPTIONS "$UPDATE_URL?$1" 2>&1) || wget_status=$?
    rm -f "$wgetrc"
  else
    # shellcheck disable=SC2086 # WGET_OPTIONS holds several options
    reply=$(wget -q -O - -T 30 -U "$USER_AGENT" $WGET_OPTIONS --header "Authorization: $AUTHORIZATION" "$UPDATE_URL?$1" 2>&1) || wget_status=$?
  fi
  if is_answer "$reply"; then
    printf '%s\n' "$reply"
    is_success "$reply"
    return
  fi
  last_reply=$reply
  if [ -z "$last_reply" ]; then
    # GNU wget: 4 network, 5 TLS, 6 authentication (wrong username or secret), 8 server error.
    last_reply="no answer from the server (wget exit code $wget_status)"
  fi
  if [ "$SERVER_SCHEME" = https ] && [ "$PIN_SERVER" = 1 ] && command -v openssl > /dev/null 2>&1; then
    for server_type in A AAAA; do
      server_address=$(lookup "$server_type" "$SERVER_HOST") || continue
      reply=$(openssl_get "$server_address" "$UPDATE_PATH?$1")
      if is_answer "$reply"; then
        printf '%s\n' "$reply"
        is_success "$reply"
        return
      fi
    done
  fi
  printf '%s\n' "$last_reply"
  return 1
}`;
}

// --- PowerShell ------------------------------------------------------------------

export function powerShellScript(input: ScriptInput): string {
  const t = target(input.baseUrl);
  const installDir = "C:\\ProgramData\\ddns-manager";
  const installPath = `${installDir}\\${stem(input.fqdn)}.ps1`;
  const resolvers = PUBLIC_RESOLVERS.map((resolver) => `'${resolver}'`).join(", ");
  return String.raw`# ddns-manager update script for ${input.fqdn} (Windows PowerShell 5.1 or PowerShell 7)
#
# Sends an update when the public IPv4 or IPv6 address differs from the
# published DNS record, and logs every change. It does not need a local DNS
# resolver: names are looked up at public DNS servers given by address, and
# curl.exe (part of Windows 10 1803 and later) reaches the update server at the
# address found there. Without curl.exe it falls back to Invoke-WebRequest.
#
# Install (PowerShell as administrator): save the file as
#   ${installPath}
# then allow only administrators and SYSTEM to read it, and run it every 5 minutes:
#   Unblock-File ${installPath}
#   icacls ${installDir} /inheritance:r /grant:r "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F"
#   $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${installPath}"'
#   $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)
#   Register-ScheduledTask -TaskName 'ddns-manager ${input.fqdn}' -Action $action -Trigger $trigger -User 'SYSTEM'
#
# The file contains the update secret: keep it readable for administrators only.

$HostName = ${powerShellQuote(input.fqdn)}
# HTTP Basic credentials of the update username ${powerShellQuote(input.username)} (base64, not encrypted).
$Authorization = ${powerShellQuote(basicAuthorization(input.username, input.secret))}
$ServerHost = ${powerShellQuote(t.host)}
$ServerPort = ${t.port}
$PinServer = $${t.pin ? "true" : "false"}
$UpdateUrl = ${powerShellQuote(t.updateUrl)}
$UpdateIPv4 = $${input.ipv4 ? "true" : "false"}
$UpdateIPv6 = $${input.ipv6 ? "true" : "false"}
$LogFile = Join-Path $PSScriptRoot ${powerShellQuote(`${input.fqdn}.log`)}

# Public DNS servers, by address, tried in this order.
$Resolvers = @(${resolvers})
$TimeoutSeconds = 10
$UserAgent = '${USER_AGENT} (powershell)'

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$Curl = Get-Command curl.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1

function Write-Log([string]$Message) {
  $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Add-Content -Path $LogFile -Value $line -Encoding UTF8
}

# Keeps the log small: the last 500 lines once it is over 100 KB.
function Limit-Log {
  if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 102400) {
    $keep = Get-Content -Path $LogFile -Tail 500
    Set-Content -Path $LogFile -Value $keep -Encoding UTF8
  }
}

function Test-Address([string]$Text, [int]$Family) {
  $address = $null
  if (-not [Net.IPAddress]::TryParse($Text, [ref]$address)) { return $false }
  if ($Family -eq 4) {
    return ($address.AddressFamily -eq [Net.Sockets.AddressFamily]::InterNetwork) -and ($Text -match '^\d{1,3}(\.\d{1,3}){3}$')
  }
  return ($address.AddressFamily -eq [Net.Sockets.AddressFamily]::InterNetworkV6) -and ($Text -notmatch '%')
}

# The first candidate that is an address of the family.
function Select-Address([object[]]$Candidates, [int]$Family) {
  foreach ($candidate in @($Candidates)) {
    if ($null -eq $candidate) { continue }
    $text = ([string]$candidate).Trim().Trim('"')
    if (Test-Address $text $Family) { return $text }
  }
  return $null
}

# Asks one DNS server directly; returns the answers as strings.
function Get-DnsAnswer([string]$Name, [string]$Type, [string]$Server) {
  try {
    $records = Resolve-DnsName -Name $Name -Type $Type -Server $Server -DnsOnly -NoHostsFile -QuickTimeout -ErrorAction Stop
  } catch {
    return @()
  }
  $answers = @()
  foreach ($record in @($records)) {
    if ([string]$record.Type -ne $Type) { continue }
    if ($Type -eq 'TXT') { $answers += @($record.Strings) }
    elseif ($record.PSObject.Properties['IPAddress']) { $answers += [string]$record.IPAddress }
  }
  return $answers
}

# Looks the name up at the public DNS servers; returns the first address found.
function Resolve-PublicName([string]$Name, [int]$Family) {
  $type = 'A'
  if ($Family -eq 6) { $type = 'AAAA' }
  foreach ($server in $Resolvers) {
    $found = Select-Address (Get-DnsAnswer $Name $type $server) $Family
    if ($found) { return $found }
  }
  return $null
}

# A GET request; with curl.exe to the given address (if any), so no local
# resolver is needed. Returns the body or the error message.
function Invoke-Get([string]$Url, [string]$UrlHost, [int]$Port, [string]$Address, [int]$Family, [string]$Auth) {
  if ($Curl) {
    $ErrorActionPreference = 'Continue'
    $curlArgs = @('-sS', '--max-time', [string]($TimeoutSeconds * 3), '-A', $UserAgent)
    if ($Family -eq 4) { $curlArgs += '-4' } elseif ($Family -eq 6) { $curlArgs += '-6' }
    if ($Address) {
      $pinned = $Address
      if ($Address.Contains(':')) { $pinned = '[' + $Address + ']' }
      $curlArgs += @('--resolve', ('{0}:{1}:{2}' -f $UrlHost, $Port, $pinned))
    }
    $curlArgs += $Url
    if ($Auth) {
      # The header as curl configuration on standard input, not in the process list.
      $curlArgs = @('-K', '-') + $curlArgs
      $output = ('header = "Authorization: ' + $Auth + '"') | & $Curl.Source @curlArgs 2>&1
    } else {
      $output = & $Curl.Source @curlArgs 2>&1
    }
    return (($output | ForEach-Object { [string]$_ }) -join [Environment]::NewLine).Trim()
  }
  try {
    $headers = @{ 'User-Agent' = $UserAgent }
    if ($Auth) { $headers['Authorization'] = $Auth }
    $response = Invoke-WebRequest -Uri $Url -Headers $headers -UseBasicParsing -TimeoutSec ($TimeoutSeconds * 3)
    return ([string]$response.Content).Trim()
  } catch {
    # The body of an error answer (e.g. badauth with 401) is in ErrorDetails.
    if ($_.ErrorDetails -and $_.ErrorDetails.Message) { return ([string]$_.ErrorDetails.Message).Trim() }
    return 'error: ' + $_.Exception.Message
  }
}

# The own public address: from DNS servers that answer with the caller's
# address (no lookup needed), then from web services.
function Get-PublicAddress([int]$Family) {
  if ($Family -eq 4) {
    $sources = @(
      { Get-DnsAnswer 'myip.opendns.com' 'A' '208.67.222.222' },
      { Get-DnsAnswer 'o-o.myaddr.l.google.com' 'TXT' '216.239.32.10' },
      { Invoke-Get 'https://api.ipify.org/' 'api.ipify.org' 443 (Resolve-PublicName 'api.ipify.org' 4) 4 '' },
      { Invoke-Get 'https://ipv4.icanhazip.com/' 'ipv4.icanhazip.com' 443 (Resolve-PublicName 'ipv4.icanhazip.com' 4) 4 '' }
    )
  } else {
    $sources = @(
      { Get-DnsAnswer 'myip.opendns.com' 'AAAA' '2620:119:35::35' },
      { Get-DnsAnswer 'o-o.myaddr.l.google.com' 'TXT' '2001:4860:4802:32::a' },
      { Invoke-Get 'https://api6.ipify.org/' 'api6.ipify.org' 443 (Resolve-PublicName 'api6.ipify.org' 6) 6 '' },
      { Invoke-Get 'https://ipv6.icanhazip.com/' 'ipv6.icanhazip.com' 443 (Resolve-PublicName 'ipv6.icanhazip.com' 6) 6 '' }
    )
  }
  foreach ($source in $sources) {
    $found = Select-Address @(& $source) $Family
    if ($found) { return $found }
  }
  return $null
}

function Test-Answer([string]$Reply) { return $Reply -match '^(good|nochg|nohost|badauth|notfqdn|numhost|abuse|badrequest|911|dnserr|badagent)( |$)' }

function Test-Success([string]$Reply) {
  foreach ($line in ($Reply -split '\r?\n')) {
    if ($line -notmatch '^(good|nochg)( |$)') { return $false }
  }
  return $true
}

# Sends the update: to the server's IPv4 address, then its IPv6 address (both
# from the public DNS servers), and last through the local resolver.
function Send-Update([string]$Query) {
  $url = $UpdateUrl + '?' + $Query
  $attempts = @()
  if ($PinServer) {
    $attempts += Resolve-PublicName $ServerHost 4
    $attempts += Resolve-PublicName $ServerHost 6
  }
  $attempts += ''
  $reply = ''
  foreach ($address in $attempts) {
    if ($null -eq $address) { continue }
    $reply = Invoke-Get $url $ServerHost $ServerPort $address 0 $Authorization
    if (Test-Answer $reply) { return @{ Ok = (Test-Success $reply); Reply = $reply } }
  }
  return @{ Ok = $false; Reply = $reply }
}

try {
  Limit-Log
  $query = @('hostname=' + $HostName)
  $changes = @()
  foreach ($family in 4, 6) {
    if ($family -eq 4) { $enabled = $UpdateIPv4; $param = 'myipv4' } else { $enabled = $UpdateIPv6; $param = 'myipv6' }
    if (-not $enabled) { continue }
    $current = Get-PublicAddress $family
    if (-not $current) { continue }
    $published = Resolve-PublicName $HostName $family
    if (-not $published) { $published = 'none' }
    if ($current -ne $published) { $changes += ('IPv{0} {1} -> {2}' -f $family, $published, $current) }
    $query += ($param + '=' + $current)
  }
  if ($query.Count -eq 1) {
    Write-Log 'No public address found; is the network up?'
    exit 1
  }
  if ($changes.Count -eq 0) { exit 0 }
  Write-Log ('Address changed: ' + ($changes -join '; '))
  $result = Send-Update ($query -join '&')
  $reply = ($result.Reply -replace '\r?\n', ' ').Trim()
  if ($result.Ok) {
    Write-Log ('Updated: ' + $reply)
    exit 0
  }
  Write-Log ('Update failed: ' + $reply)
  exit 1
} catch {
  Write-Log ('Error: ' + $_.Exception.Message)
  exit 1
}
`;
}
