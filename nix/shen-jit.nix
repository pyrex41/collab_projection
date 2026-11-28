{ stdenvNoCC, fetchurl }:

let
  version = "0.13";
  releases = {
    aarch64-darwin = {
      platform = "macos-arm64";
      sha256 = "02xv4gx72fkfr3b17ba7676kh2qndz3cfyafkmyzh1miqnry0va7";
    };
    aarch64-linux = {
      platform = "linux-arm64-static";
      sha256 = "0vwihqngk9gywj6a6shzpnqd3kh7hq4jpk9m00sdj26jvnbm45k8";
    };
    x86_64-linux = {
      platform = "linux-x86_64-static";
      sha256 = "0hz6api8g64cfcdd24lfxwm7qijasfdilcwczk9c8y36gnlynylm";
    };
  };
  release = releases.${stdenvNoCC.hostPlatform.system};
in
stdenvNoCC.mkDerivation {
  pname = "shen-jit";
  inherit version;
  src = fetchurl {
    url = "https://github.com/tizoc/shen-jit/releases/download/v${version}/shen-jit-${version}-${release.platform}.tar.gz";
    inherit (release) sha256;
  };
  dontBuild = true;
  dontFixup = true;
  installPhase = ''
    mkdir -p "$out/bin" "$out/share/licenses/shen-jit"
    cp shen-jit "$out/bin/"
    cp -R lib "$out/"
    cp LICENSE*.txt "$out/share/licenses/shen-jit/"
  '';
}
