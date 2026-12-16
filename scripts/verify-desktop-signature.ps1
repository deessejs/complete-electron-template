param(
  [string]$ReleaseDirectory = 'apps/desktop/release',
  # Optional: when set, replaces the config publisher list (the update proof passes the owner-supplied signer name).
  [string]$PublisherName = ''
)

$ErrorActionPreference = 'Stop'

# Fails closed: an unset or empty publisher list, an unsigned installer, or a signer mismatch stops the release.
if ([string]::IsNullOrWhiteSpace($PublisherName)) {
  $config = Get-Content -Raw -LiteralPath 'apps/desktop/electron-builder.json' | ConvertFrom-Json
  $expectedPublishers = @($config.win.publisherName | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
} else {
  $expectedPublishers = @($PublisherName)
}
if ($expectedPublishers.Count -eq 0) { throw 'win.publisherName must be configured.' }

$installers = @(Get-ChildItem -LiteralPath $ReleaseDirectory -Filter '*.exe')
if ($installers.Count -ne 1) { throw 'Expected exactly one NSIS installer.' }

$signature = Get-AuthenticodeSignature -LiteralPath $installers[0].FullName
if ($signature.Status -ne 'Valid' -or $null -eq $signature.SignerCertificate) {
  throw "Installer signature is not valid: $($signature.Status)"
}

$subject = $signature.SignerCertificate.Subject
$matched = $false
foreach ($publisher in $expectedPublishers) {
  if ($subject.Contains([string]$publisher)) { $matched = $true }
}
if (-not $matched) { throw 'Installer signer does not match the expected publisher.' }

Write-Output "Validated Authenticode signature for $($installers[0].Name)."
