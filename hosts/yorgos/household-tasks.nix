# Nhà, a household task tracker, at https://nha.wrx.sh.
# ~/code/household-tasks/DEPLOY.md is the contract this implements.
{
  dotfiles.containerApps.household-tasks = {
    image = "ghcr.io/wonrax/household-tasks:latest";
    # DATABASE_URL=postgresql://nha:<pass>@host.containers.internal:5432/nha
    # ADMIN_TOKEN=<gates /admin>
    # VAPID_SUBJECT, VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY for web push
    secret = "op://host-yorgos/household-tasks/envfile";
    network = "household-tasks";
    postgres.enable = true; # the nha role and database were created by hand

    containers = {
      household-tasks-migrate = {
        kind = "migration";
        cmd = [
          "node"
          "dist/migrate.js"
        ];
      };
      household-tasks-web.port = {
        host = 3020;
        container = 3000;
      };
      # Sends the queued notifications
      household-tasks-worker.cmd = [
        "node"
        "dist/worker.js"
      ];
    };
  };
}
