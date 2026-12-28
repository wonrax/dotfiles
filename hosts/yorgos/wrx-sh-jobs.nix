# Small scheduled jobs on the wrx-sh database.
{ pkgs, config, ... }:

let
  notifyChannelId = "1410446590472224888"; # same channel as db-backup.nix
in
{
  systemd.services.github-profile-views = {
    description = "Post new GitHub profile views to Discord";
    after = [
      "network-online.target"
      "opnix-secrets.service"
      "postgresql.service"
    ];
    wants = [ "network-online.target" ];
    startAt = "hourly";
    path = [
      config.services.postgresql.package
      pkgs.curl
      pkgs.jq
    ];
    serviceConfig = {
      Type = "oneshot";
      User = "postgres";
      EnvironmentFile = config.services.onepassword-secrets.secretPaths.wrxSh; # DISCORD_TOKEN
      StateDirectory = "github-profile-views";
    };
    script = ''
      set -o pipefail

      count=$(psql -d wrx-sh -Atc "SELECT count FROM counters WHERE key = 'github-profile-views'")
      state=$STATE_DIRECTORY/last-count
      last=$(cat "$state" 2>/dev/null || echo "$count")

      # The count is saved last, so views are reported again if Discord is down
      if (( count > last )); then
        jq -n --arg content "$((count - last)) new GitHub profile views" '{$content}' \
          | curl --fail --silent --show-error --max-time 30 --output /dev/null \
              -H "Authorization: Bot $DISCORD_TOKEN" \
              -H "Content-Type: application/json" \
              --data @- \
              "https://discord.com/api/v10/channels/${notifyChannelId}/messages"
      fi
      echo "$count" > "$state"
    '';
  };

  systemd.services.blog-comments-demo-cleanup = {
    description = "Remove visitors' replies to the blog's demo comment";
    after = [ "postgresql.service" ];
    startAt = "monthly";
    path = [ config.services.postgresql.package ];
    serviceConfig = {
      Type = "oneshot";
      User = "postgres";
    };
    script = ''
      psql -d wrx-sh -v ON_ERROR_STOP=1 -c "DELETE FROM blog_comments WHERE parent_id = 3"
    '';
  };
}
