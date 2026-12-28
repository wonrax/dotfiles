# Cadence, an adaptive LLM course studio, at https://cadence.wrx.sh. The web process also works off the
# lesson and quiz jobs. ~/code/cadence/DEPLOY.md is the contract this implements.
{
  dotfiles.containerApps.cadence = {
    image = "ghcr.io/wonrax/cadence:latest";
    # DATABASE_URL=postgresql://cadence:<pass>@host.containers.internal:5432/cadence
    # SESSION_SECRET=<random; logins silently break without it>
    # LLM_PROVIDER=anthropic (or openai; generates canned content when unset)
    # ANTHROPIC_API_KEY=<key> (or OPENAI_API_KEY)
    secret = "op://host-yorgos/cadence/envfile";
    postgres = {
      enable = true;
      # Owning the database is also what allows drizzle to create tables in the public schema
      database = "cadence";
    };

    containers = {
      cadence-migrate = {
        kind = "migration";
        cmd = [
          "node"
          "dist/migrate.js"
        ];
      };
      cadence-web.port = {
        host = 3021;
        container = 3000;
      };
    };
  };
}
