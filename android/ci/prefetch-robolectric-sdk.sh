#!/usr/bin/env bash
set -euo pipefail

# Robolectric 4.17 DefaultSdkProvider uses this instrumented API 35 JAR.
version=15-robolectric-13954326-i7
sha512=5fc64ffccf4788154162686b3966ddd63abea8326542c465e2a7f0129fc92770d0e1e8ddcfabd7f1500e491ec02e3b4104b9e51b61fccd9cf08006c9dc02987c
artifact="org/robolectric/android-all-instrumented/$version/android-all-instrumented-$version.jar"
destination="$HOME/.m2/repository/$artifact"
mkdir -p "$(dirname "$destination")"
if [[ -f "$destination" ]]; then exit 0; fi
temporary=$(mktemp "$(dirname "$destination")/download.XXXXXX")
trap 'rm -- "$temporary"' EXIT
for mirror in https://maven-central.storage-download.googleapis.com/maven2 https://repo.maven.apache.org/maven2; do
    if curl --fail --silent --show-error --location --retry 1 --max-time 40 "$mirror/$artifact" --output "$temporary" &&
       printf '%s  %s\n' "$sha512" "$temporary" | sha512sum --check --status; then
        cp "$temporary" "$destination"
        echo "ROBOLECTRIC_PREFETCH $version $mirror $(date -u +%FT%TZ)"
        exit 0
    fi
done
# Preserve normal test resolution if the bounded prefetch hits infrastructure failures.
echo "::warning::Robolectric SDK prefetch failed; the tests will resolve it through Maven"
