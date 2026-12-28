{ user, ... }:
{
  imports = [ ../profiles/mac.nix ];

  system.stateVersion = 6;
  home-manager.users.${user.username}.home.stateVersion = "25.11";
}
