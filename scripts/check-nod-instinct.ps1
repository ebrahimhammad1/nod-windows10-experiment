# Nod + Instinct one-command check (Windows 10, PowerShell 5.1+). Read-only: changes nothing.
# Run from the repo root:  powershell -ExecutionPolicy Bypass -File scripts\check-nod-instinct.ps1
# Add -Tests to also run the repo's test suites (slow).
param([switch]$Tests)
$ErrorActionPreference = 'Continue'
$script:fail = 0; $script:warn = 0
function Report($state, $name, $detail) {
  $c = @{PASS='Green'; FAIL='Red'; WARN='Yellow'}[$state]
  Write-Host ("[{0}] {1}  {2}" -f $state, $name, $detail) -ForegroundColor $c
  if ($state -eq 'FAIL') { $script:fail++ } elseif ($state -eq 'WARN') { $script:warn++ }
}
# 1 Node >= 24
try { $v = (node --version) -replace '^v',''; $maj = [int]($v.Split('.')[0])
  if ($maj -ge 24) { Report PASS 'Node >= 24' "v$v" } else { Report FAIL 'Node >= 24' "found v$v" } }
catch { Report FAIL 'Node >= 24' 'node not found' }
# 2 pnpm
try { $p = (pnpm --version); Report PASS 'pnpm' $p } catch { Report FAIL 'pnpm' 'pnpm not found' }
# 3 dependencies installed
if (Test-Path 'node_modules') { Report PASS 'dependencies installed' 'node_modules present' } else { Report FAIL 'dependencies installed' 'run: pnpm install' }
# 4 Python for the Telegram bridge
try { $py = (python --version) 2>&1; Report PASS 'Python' "$py" } catch { Report WARN 'Python' 'not found (needed for Telegram bridge)' }
# 5 Telethon
try { python -c "import telethon" 2>$null; if ($LASTEXITCODE -eq 0) { Report PASS 'Telethon' 'importable' } else { Report FAIL 'Telethon' 'run: pip install telethon' } } catch { Report FAIL 'Telethon' 'python missing' }
# 6 Telegram env vars (values never printed)
foreach ($n in 'NOD_TG_API_ID','NOD_TG_API_HASH','NOD_INSTINCT_LINK_COMMAND') {
  if ([Environment]::GetEnvironmentVariable($n)) { Report PASS "env $n" 'set' } else { Report FAIL "env $n" 'not set' } }
# 7 Telegram session file
$sess = $env:NOD_TG_SESSION
if ($sess -and (Test-Path "$sess*")) { Report PASS 'Telegram login session' 'file found' }
else { Report FAIL 'Telegram login session' 'not logged in yet: run: python -m nodbridge login' }
# 8 Telegram reachability
try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 'https://api.telegram.org' -ErrorAction Stop; Report PASS 'Telegram reachable' "HTTP $($r.StatusCode)" }
catch { if ($_.Exception.Response) { Report PASS 'Telegram reachable' "HTTP $([int]$_.Exception.Response.StatusCode)" } else { Report FAIL 'Telegram reachable' $_.Exception.Message } }
# 9 WSL + browser-share distro
try { $d = (wsl -l -q) -replace "`0",'' ; if ($d -match 'browser-share') { Report PASS 'WSL distro browser-share' 'present' } else { Report FAIL 'WSL distro browser-share' 'distro not found' } }
catch { Report FAIL 'WSL' 'wsl not available' }
# 10 KasmVNC inside the distro
try { $k = (wsl -d browser-share -- sh -c "command -v Xvnc || command -v kasmvncserver" ) 2>$null
  if ($k) { Report PASS 'KasmVNC in browser-share' "$k" } else { Report FAIL 'KasmVNC in browser-share' 'not installed' } } catch { Report FAIL 'KasmVNC in browser-share' 'cannot query distro' }
# 11 Port 9222 (browser debugging)
$c = Test-NetConnection -ComputerName 127.0.0.1 -Port 9222 -WarningAction SilentlyContinue -InformationLevel Quiet
if ($c) { Report PASS 'port 9222' 'listening' } else { Report WARN 'port 9222' 'nothing listening (fine if no browser task is running)' }
# 12 Database
if ($env:DATABASE_URL) { Report PASS 'DATABASE_URL' 'set' } else { Report WARN 'DATABASE_URL' 'not set (server tests and sessions tests need Postgres)' }
# 13 Repo tests
if ($Tests) {
  pnpm exec tsx --test tests/instinct-link.test.ts tests/instinct-link-status.test.ts tests/sessions.test.ts tests/vault.test.ts
  if ($LASTEXITCODE -eq 0) { Report PASS 'tests: instinct-link + sessions + vault' 'ok' } else { Report FAIL 'tests: instinct-link + sessions + vault' 'see output' }
  if (Test-Path 'instinct-bridge') { Push-Location 'instinct-bridge'; python -m unittest discover -s tests; if ($LASTEXITCODE -eq 0) { Report PASS 'tests: Telegram bridge' 'ok' } else { Report FAIL 'tests: Telegram bridge' 'see output' }; Pop-Location } else { Report WARN 'tests: Telegram bridge' 'instinct-bridge folder not found' }
} else { Report WARN 'repo tests' 'skipped, add -Tests to run' }
Write-Host ''
Write-Host ("Result: {0} failed, {1} warnings" -f $script:fail, $script:warn)
exit $script:fail
