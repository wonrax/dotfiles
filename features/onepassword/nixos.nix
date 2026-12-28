# The 1Password app on a NixOS desktop.
{ pkgs, user, ... }:
{
  programs._1password.enable = true;
  programs._1password-gui = {
    enable = true;
    # Certain features, including CLI integration and system authentication
    # support, require enabling PolKit integration on some desktop environments
    # (e.g. Plasma).
    polkitPolicyOwners = [ user.username ];
  };

  home-manager.users.${user.username}.dotfiles.onepassword.signer =
    "${pkgs._1password-gui}/bin/op-ssh-sign";
}
