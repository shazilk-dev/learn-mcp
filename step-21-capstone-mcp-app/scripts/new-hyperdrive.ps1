# Creates one Hyperdrive config (query caching OFF) from the Postgres connection
# string on the CLIPBOARD, so the password never appears on screen, in a chat or
# in shell history. cf has no --connection-string flag, so this splits it up.
#
# Run it from the step folder:
#   1. Copy the app_connector string of the Neon branch (pooling OFF).
#   2. .\scripts\new-hyperdrive.ps1 -Name learn-mcp-step-21-staging   (or learn-mcp-step-21)
param(
  [Parameter(Mandatory = $true)][string]$Name,
  [string]$AccountId = "97d8e19e8ffe556f64b1b7b565484a93",
  [switch]$DryRun
)
$ErrorActionPreference = "Stop"
$env:CLOUDFLARE_ACCOUNT_ID = $AccountId

$raw = "$(Get-Clipboard -Raw)".Trim().Trim("'", '"')
if ($raw -notmatch '^postgres(ql)?://') { throw "The clipboard does not hold a postgres:// connection string." }
$u = [System.Uri]$raw
if ($u.Host -match '-pooler') { throw "This is the POOLED host. Copy the string with connection pooling OFF (no -pooler)." }
$userInfo = $u.UserInfo.Split(':', 2)
if ($userInfo.Count -ne 2 -or $userInfo[1] -match '^\*+$') { throw "The string has no password in it." }
$user = [System.Uri]::UnescapeDataString($userInfo[0])
if ($user -ne "app_connector") { throw "The role is '$user'. Hyperdrive must use app_connector, never the owner." }
Write-Host "Host (check in Neon that this is the branch you meant): $($u.Host)"

$body = @{
  name    = $Name
  origin  = @{
    scheme   = "postgresql"
    host     = $u.Host
    port     = $(if ($u.Port -gt 0) { $u.Port } else { 5432 })
    database = $u.AbsolutePath.TrimStart('/')
    user     = $user
    password = [System.Uri]::UnescapeDataString($userInfo[1])
  }
  caching = @{ disabled = $true }
} | ConvertTo-Json -Compress -Depth 5

$cfArgs = @("cf", "hyperdrive", "create", "--body", $body)
if ($DryRun) { $cfArgs += "--dry-run" }
$out = & npx @cfArgs 2>&1 | Out-String
# Print only safe lines, never one with the password in it.
$out -split "`n" | Where-Object { $_ -notmatch 'password' } | Write-Output
Set-Clipboard -Value " "   # clear the clipboard
