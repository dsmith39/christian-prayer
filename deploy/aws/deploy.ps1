[CmdletBinding()]
param(
    [string]$EnvFile = "deploy/aws/aws.env",
    [switch]$SkipPrepare,
    [switch]$SkipBackend,
    [switch]$SkipFrontend,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"

function Write-Step {
    param([string]$Message)

    Write-Host "`n==> $Message" -ForegroundColor Cyan
}

function Invoke-CheckedCommand {
    param(
        [string]$FilePath,
        [string[]]$Arguments,
        [string]$Description
    )

    $display = "$FilePath $($Arguments -join ' ')".Trim()
    Write-Host $display -ForegroundColor DarkGray

    if ($DryRun) {
        return
    }

    & $FilePath @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Description failed with exit code $LASTEXITCODE."
    }
}

function Parse-EnvFile {
    param([string]$Path)

    if (-not (Test-Path $Path)) {
        throw "AWS env file not found: $Path"
    }

    $values = @{}
    foreach ($rawLine in Get-Content -Path $Path) {
        $line = $rawLine.Trim()
        if (-not $line -or $line.StartsWith("#")) {
            continue
        }

        $equalsIndex = $line.IndexOf("=")
        if ($equalsIndex -lt 1) {
            continue
        }

        $key = $line.Substring(0, $equalsIndex).Trim()
        $value = $line.Substring($equalsIndex + 1).Trim()
        if (
            ($value.StartsWith('"') -and $value.EndsWith('"')) -or
            ($value.StartsWith("'") -and $value.EndsWith("'"))
        ) {
            $value = $value.Substring(1, $value.Length - 2)
        }

        $values[$key] = $value
    }

    return $values
}

function Get-RequiredValue {
    param(
        [hashtable]$Values,
        [string]$Key
    )

    $value = [string]$Values[$Key]
    if ([string]::IsNullOrWhiteSpace($value)) {
        throw "Missing required setting: $Key"
    }

    return $value.Trim()
}

function Get-OptionalValue {
    param(
        [hashtable]$Values,
        [string]$Key,
        [string]$Default = ""
    )

    $value = [string]$Values[$Key]
    if ([string]::IsNullOrWhiteSpace($value)) {
        return $Default
    }

    return $value.Trim()
}

function Assert-CommandAvailable {
    param([string]$Name)

    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        if ($DryRun) {
            Write-Host "Command not found on PATH for dry run: $Name" -ForegroundColor Yellow
            return
        }

        throw "Required command not found on PATH: $Name"
    }
}

# The zip takes whatever sits in backend/, so only committed files may be in it.
# node_modules is left out of the check because npm ci rebuilds it. Prints paths only, never contents.
function Assert-CleanBackend {
    $exclude = ":(exclude)backend/node_modules"

    $untracked = @(& git -c core.quotepath=off ls-files --others -- backend $exclude)
    if ($LASTEXITCODE -ne 0) {
        throw "Could not check backend/ for stray files. Deploy from a git checkout."
    }

    $tracked = @(& git -c core.quotepath=off ls-files -- backend $exclude)
    if ($LASTEXITCODE -ne 0) {
        throw "Could not check backend/ for .env files. Deploy from a git checkout."
    }

    $envFiles = @($tracked | Where-Object {
            $name = Split-Path -Leaf $_
            $name -like "*.env*" -and $name -ne ".env.example"
        })

    $blocked = @($untracked) + $envFiles
    if ($blocked.Count -gt 0) {
        $list = ($blocked | ForEach-Object { "  $_" }) -join "`n"
        throw "Refusing to package backend/. These files are untracked or are .env files:`n$list`nMove them out, or deploy from a clean worktree."
    }

    $changed = @(& git -c core.quotepath=off status --porcelain --untracked-files=no -- backend)
    if ($changed.Count -gt 0) {
        Write-Host "Warning: backend/ has uncommitted changes that will go into the zip:`n$($changed -join "`n")" -ForegroundColor Yellow
    }
}

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $repoRoot

$envFilePath = Join-Path $repoRoot $EnvFile
$envValues = Parse-EnvFile -Path $envFilePath

$awsRegion = Get-RequiredValue -Values $envValues -Key "AWS_REGION"
$lambdaFunctionName = Get-OptionalValue -Values $envValues -Key "LAMBDA_FUNCTION_NAME" -Default "faithrequest-api"
$frontendBucket = Get-OptionalValue -Values $envValues -Key "FRONTEND_S3_BUCKET"
$cloudFrontDistributionId = Get-OptionalValue -Values $envValues -Key "CLOUDFRONT_DISTRIBUTION_ID"

$zipPath = Join-Path $repoRoot "deploy/aws/out/faithrequest-api.zip"
$frontendPath = Join-Path $repoRoot "deploy/aws/out/frontend"
$backendPath = Join-Path $repoRoot "backend"

Write-Step "Checking required CLI tools"
Assert-CommandAvailable -Name "node"
Assert-CommandAvailable -Name "npm"
Assert-CommandAvailable -Name "aws"

if (-not $SkipBackend) {
    Write-Step "Checking what would go into the backend zip"
    Assert-CleanBackend
}

if (-not $SkipPrepare) {
    Write-Step "Generating deploy artifacts from $EnvFile"
    Invoke-CheckedCommand -FilePath "node" -Arguments @("deploy/aws/prepare.js", "--env-file", $EnvFile) -Description "AWS prepare"
}

# A dry run skips prepare.js, so a clean checkout has no bundle yet. A real run builds it first.
if ((-not $SkipFrontend) -and (-not (Test-Path $frontendPath))) {
    if (-not $DryRun) {
        throw "Generated frontend bundle not found: $frontendPath"
    }
    Write-Host "No frontend bundle here yet, so this dry run doesn't check it. A real run builds it with prepare.js (or run: npm run aws:prepare)." -ForegroundColor Yellow
}

if (-not $SkipBackend) {
    Write-Step "Installing production backend dependencies"
    Invoke-CheckedCommand -FilePath "npm" -Arguments @("--prefix", "backend", "ci", "--omit=dev") -Description "npm ci"

    Write-Step "Packaging backend for Lambda"
    # deploy/aws/out/ is ignored by git, so a clean checkout doesn't have it.
    $null = New-Item -ItemType Directory -Force (Split-Path -Parent $zipPath)

    # A dry run builds a throwaway zip to prove this step works, then removes it.
    $packagePath = $zipPath
    if ($DryRun) {
        $packagePath = Join-Path (Split-Path -Parent $zipPath) "faithrequest-api.dryrun.zip"
    }

    if (Test-Path $packagePath) {
        Remove-Item $packagePath -Force
    }
    # Tests and local dev files stay out of the zip. Lambda starts at lambda.handler.
    $devOnly = @("tests", "server.js", "requests.http", "README.md", ".env.example", ".gitignore")
    $packageItems = @(Get-ChildItem -LiteralPath $backendPath | Where-Object { $devOnly -notcontains $_.Name })
    Compress-Archive -LiteralPath $packageItems.FullName -DestinationPath $packagePath -Force

    if ($DryRun) {
        $size = [math]::Round((Get-Item $packagePath).Length / 1MB, 2)
        Remove-Item $packagePath -Force
        Write-Host "Zip check passed ($size MB), then removed. Nothing was sent." -ForegroundColor DarkGray
        if (-not (Test-Path (Join-Path $backendPath "node_modules"))) {
            Write-Host "backend/node_modules is not installed here, so that size leaves out dependencies. A real run installs them first." -ForegroundColor Yellow
        }
    }

    Write-Step "Updating Lambda function code"
    Invoke-CheckedCommand -FilePath "aws" -Arguments @("lambda", "update-function-code", "--function-name", $lambdaFunctionName, "--zip-file", "fileb://deploy/aws/out/faithrequest-api.zip", "--region", $awsRegion) -Description "Lambda code update"
}

if (-not $SkipFrontend -and $frontendBucket) {
    Write-Step "Uploading frontend bundle to S3"
    Invoke-CheckedCommand -FilePath "aws" -Arguments @("s3", "sync", "deploy/aws/out/frontend", "s3://$frontendBucket", "--delete", "--region", $awsRegion) -Description "S3 sync"

    if ($cloudFrontDistributionId) {
        Write-Step "Invalidating CloudFront cache"
        Invoke-CheckedCommand -FilePath "aws" -Arguments @("cloudfront", "create-invalidation", "--distribution-id", $cloudFrontDistributionId, "--paths", "/*") -Description "CloudFront invalidation"
    }
}

Write-Step "Deployment workflow finished"
if ($DryRun) {
    Write-Host "Dry run only. No remote changes were made." -ForegroundColor Yellow
}
