# Carga el token de la plataforma de matrícula de PRODUCCIÓN en .env.local de esta carpeta (solo en esta PC).
# Pide usuario y contraseña en una ventana; el token no se muestra en pantalla y la contraseña no se guarda.
$ErrorActionPreference = 'Stop'
$archivo = Join-Path $PSScriptRoot '.env.local'

$cred = Get-Credential -Message 'Usuario y contraseña de la plataforma de matrícula (producción)'
$body = @{ username = $cred.UserName; password = $cred.GetNetworkCredential().Password } | ConvertTo-Json
$r = Invoke-RestMethod -Method Post -Uri 'https://platform.savia.school/api/auth/login' `
  -ContentType 'application/json' -Headers @{ Accept = 'application/json' } -Body $body
$t = $r.token
if (-not $t) { throw 'La plataforma no devolvió un token. Revisa el usuario y la contraseña.' }

$lineas = if (Test-Path $archivo) { @(Get-Content $archivo) } else { @() }
$lineas = @($lineas | Where-Object { $_ -notmatch '^(PLATFORM_URL|PLATFORM_STAFF_TOKEN)=' })
$lineas = @('PLATFORM_URL=https://platform.savia.school', "PLATFORM_STAFF_TOKEN=$t") + $lineas
[IO.File]::WriteAllLines($archivo, $lineas)

Write-Host "Listo: token guardado en $archivo ($($t.Length) caracteres). Roles: $($r.authorizations.roles -join ', ')"
Remove-Variable t, r, body, cred
