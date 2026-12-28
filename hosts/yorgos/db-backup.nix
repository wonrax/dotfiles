# Dumps every PostgreSQL database to S3 each night and reports to Discord, whether it worked or not.
# Files that the apps keep outside of Postgres are not backed up.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  # AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and DISCORD_TOKEN
  envFile = config.services.onepassword-secrets.secretPaths.wrxSh;

  bucketName = "wrx-sh";
  region = "ap-east-1";
  prefix = "wrx-sh-postgres-backup/";
  filename = "yorgos-backup";
  versionsToKeep = 5;
  notifyChannelId = "1410446590472224888";

  # Reads the message from stdin.
  notifyDiscord = pkgs.writeShellApplication {
    name = "db-backup-notify";
    runtimeInputs = [
      pkgs.curl
      pkgs.jq
    ];
    text = ''
      : "''${DISCORD_TOKEN:?DISCORD_TOKEN must be set}"
      jq --raw-input --slurp '{ content: . }' \
        | curl --fail --silent --show-error --max-time 30 --retry 5 --retry-all-errors --output /dev/null \
            -H "Content-Type: application/json" \
            -H "Authorization: Bot $DISCORD_TOKEN" \
            --data @- \
            "https://discord.com/api/v10/channels/${notifyChannelId}/messages"
    '';
  };

  backup = pkgs.writeShellApplication {
    name = "db-backup";
    runtimeInputs = [
      config.services.postgresql.package # pg_dumpall has to match the server
      notifyDiscord
      pkgs.awscli2
      pkgs.coreutils
      pkgs.findutils
      pkgs.gnugrep
      pkgs.gzip
    ];
    text = ''
      : "''${AWS_ACCESS_KEY_ID:?AWS_ACCESS_KEY_ID must be set}"
      : "''${AWS_SECRET_ACCESS_KEY:?AWS_SECRET_ACCESS_KEY must be set}"
      export AWS_DEFAULT_REGION=${region}

      name="$(date +%Y%m%d%H%M%S)-${filename}.sql.gz"
      url="s3://${bucketName}/${prefix}$name"

      echo "Backing up to $url"
      # When the dump breaks off, aws still uploads what it got. Remove that, so it can't pass for a
      # backup or push a good one out below.
      if ! pg_dumpall -U postgres | gzip | aws s3 cp - "$url"; then
        aws s3 rm "$url" || true
        exit 1
      fi

      size=$(aws s3api head-object --bucket ${bucketName} --key "${prefix}$name" \
        --query ContentLength --output text)

      echo "Removing older versions"
      aws s3api list-objects-v2 --bucket ${bucketName} --prefix ${prefix} \
        --query 'Contents[].[Key]' --output text \
        | { grep -E '^${prefix}[0-9]{14}-${filename}\.sql\.gz$' || true; } \
        | sort -r \
        | tail -n +${toString (versionsToKeep + 1)} \
        | xargs -r -I {} aws s3 rm "s3://${bucketName}/{}"

      # The backup is fine even if nobody hears of it
      db-backup-notify <<EOF || echo "Failed to send the Discord notification" >&2
      ✅ ${config.networking.hostName} database has been backed up

      **File:** \`$name\`
      **Size:** $(numfmt --to=iec --suffix=B "$size")
      **S3 URL:** \`$url\`
      EOF
    '';
  };
in
{
  systemd.services.db-backup = {
    description = "Daily PostgreSQL backup to S3";
    after = [
      "network-online.target"
      "opnix-secrets.service"
      "postgresql.target"
    ];
    wants = [ "network-online.target" ];
    onFailure = [ "db-backup-failed.service" ];
    environment.HOME = "/tmp"; # aws keeps a cache
    serviceConfig = {
      Type = "oneshot";
      User = "postgres";
      EnvironmentFile = envFile;
      ExecStart = lib.getExe backup;
      # An upload that hangs should count as a failure too
      TimeoutStartSec = "1h";
      ProtectSystem = "strict";
      ProtectHome = true;
      PrivateTmp = true;
      NoNewPrivileges = true;
      LockPersonality = true;
      MemoryDenyWriteExecute = true;
      RestrictSUIDSGID = true;
      RestrictRealtime = true;
      DevicePolicy = "closed";
      CapabilityBoundingSet = "";
      SystemCallFilter = "@system-service";
    };
  };

  systemd.services.db-backup-failed = {
    description = "Report a failed PostgreSQL backup to Discord";
    after = [ "network-online.target" ];
    wants = [ "network-online.target" ];
    serviceConfig = {
      Type = "oneshot";
      DynamicUser = true;
      EnvironmentFile = envFile;
    };
    script = ''
      echo '❌ ${config.networking.hostName} database backup failed. See `journalctl -u db-backup`.' \
        | ${lib.getExe notifyDiscord}
    '';
  };

  systemd.timers.db-backup = {
    description = "Daily PostgreSQL backup to S3";
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnCalendar = "daily";
      Persistent = true;
      RandomizedDelaySec = "10m";
    };
  };
}
