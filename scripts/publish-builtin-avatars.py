import argparse
import datetime
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import sys
import urllib.error
import urllib.parse
import urllib.request


PREFIX = "avatars/v1/"
CACHE_CONTROL = "public, max-age=31536000, immutable"


def sha256(content):
    return hashlib.sha256(content).hexdigest()


def assets(directory):
    catalog = json.loads((directory / "catalog.json").read_text(encoding="utf-8"))
    identifiers = set()
    output = []
    for avatar in catalog:
        identifier = avatar["id"]
        if not re.fullmatch(r"(?:anime|beach|landscape)-[a-z]+", identifier) or identifier in identifiers:
            raise ValueError("Invalid or duplicate built-in avatar ID")
        identifiers.add(identifier)
        if avatar["file"] != identifier + ".jpg":
            raise ValueError("Only catalogued built-in JPEG files can be published")
        content = (directory / avatar["file"]).read_bytes()
        if not content.startswith(b"\xff\xd8\xff") or len(content) > 500_000:
            raise ValueError("Invalid built-in JPEG")
        output.append((avatar["file"], content, "image/jpeg"))
    if len(identifiers) != 12:
        raise ValueError("Expected twelve version 1 built-in avatars")
    for filename, content_type in [
        ("catalog.json", "application/json; charset=utf-8"),
        ("README.md", "text/plain; charset=utf-8"),
        ("CC0-1.0.txt", "text/plain; charset=utf-8"),
        ("CC-BY-SA-4.0.txt", "text/plain; charset=utf-8"),
    ]:
        output.append((filename, (directory / filename).read_bytes(), content_type))
    return output


def signed_request(method, key="", content=b"", extra_headers=None):
    account = os.environ["R2_ACCOUNT_ID"]
    access_key = os.environ["R2_ACCESS_KEY_ID"]
    secret = os.environ["R2_SECRET_ACCESS_KEY"]
    bucket = os.environ.get("R2_BUCKET", "filter-manage")
    if not re.fullmatch(r"[a-f0-9]{32}", account) or not re.fullmatch(r"[a-z0-9-]+", bucket):
        raise ValueError("Invalid R2 account or bucket")
    host = account + ".r2.cloudflarestorage.com"
    path = "/" + bucket + ("/" + urllib.parse.quote(key, safe="/-_.~") if key else "")
    timestamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    datestamp = timestamp[:8]
    digest = sha256(content)
    headers = {"host": host, "x-amz-date": timestamp, "x-amz-content-sha256": digest}
    headers.update(extra_headers or {})
    names = ";".join(sorted(headers))
    canonical_headers = "".join(name + ":" + headers[name].strip() + "\n" for name in sorted(headers))
    canonical = "\n".join([method, path, "", canonical_headers, names, digest])
    scope = datestamp + "/auto/s3/aws4_request"
    string_to_sign = "\n".join(["AWS4-HMAC-SHA256", timestamp, scope, sha256(canonical.encode())])
    signing_key = ("AWS4" + secret).encode()
    for part in [datestamp, "auto", "s3", "aws4_request"]:
        signing_key = hmac.new(signing_key, part.encode(), hashlib.sha256).digest()
    signature = hmac.new(signing_key, string_to_sign.encode(), hashlib.sha256).hexdigest()
    headers["Authorization"] = "AWS4-HMAC-SHA256 Credential=" + access_key + "/" + scope + ", SignedHeaders=" + names + ", Signature=" + signature
    request = urllib.request.Request("https://" + host + path, data=content if method == "PUT" else None, method=method, headers=headers)
    try:
        return urllib.request.urlopen(request, timeout=45)
    except urllib.error.HTTPError as failure:
        if failure.code == 404:
            return None
        raise RuntimeError("R2 " + method + " failed (HTTP " + str(failure.code) + ")") from None


def publish(directory, check_only, verify_only, upload_only=False):
    entries = assets(directory)
    if check_only:
        response = signed_request("HEAD")
        if response is None:
            raise RuntimeError("Target bucket does not exist")
        print("Target bucket access: HTTP " + str(response.status))
        response.close()
        return
    public_base = os.environ.get("R2_PUBLIC_URL", "https://filter-manage-download.xyls.us.kg").rstrip("/")
    if not public_base.startswith("https://"):
        raise ValueError("R2_PUBLIC_URL must use HTTPS")
    for filename, content, content_type in entries:
        key = PREFIX + filename
        if not verify_only:
            existing = signed_request("GET", key)
            if existing is not None:
                with existing:
                    if sha256(existing.read()) != sha256(content):
                        raise RuntimeError("Refusing to overwrite different immutable asset: " + key)
                print("Already present: " + key)
            else:
                response = signed_request("PUT", key, content, {
                    "content-type": content_type,
                    "cache-control": CACHE_CONTROL,
                    "if-none-match": "*",
                    "x-amz-meta-sha256": sha256(content),
                })
                if response is None:
                    raise RuntimeError("R2 upload failed: " + key)
                response.close()
                print("Uploaded: " + key, flush=True)
        if upload_only:
            continue
        request = urllib.request.Request(public_base + "/" + key, headers={"User-Agent": "Filter-Manage-Asset-Publisher/1"})
        try:
            with urllib.request.urlopen(request, timeout=45) as response:
                if sha256(response.read()) != sha256(content):
                    raise RuntimeError("Public asset checksum mismatch: " + key)
                if response.headers.get("Content-Type", "").split(";")[0] != content_type.split(";")[0]:
                    raise RuntimeError("Public asset type mismatch: " + key)
                if "max-age=31536000" not in response.headers.get("Cache-Control", ""):
                    raise RuntimeError("Public asset cache policy mismatch: " + key)
        except urllib.error.HTTPError as failure:
            raise RuntimeError("Public asset verification failed (HTTP " + str(failure.code) + "): " + key) from None
        print("Verified: " + key, flush=True)
    print(("Published " if upload_only else "Verified ") + "all " + str(len(entries)) + " public built-in avatar assets")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Publish versioned built-in avatars to R2 without overwriting existing images")
    parser.add_argument("directory", type=Path)
    parser.add_argument("--check", action="store_true")
    operation = parser.add_mutually_exclusive_group()
    operation.add_argument("--verify-only", action="store_true")
    operation.add_argument("--upload-only", action="store_true")
    options = parser.parse_args()
    try:
        publish(options.directory, options.check, options.verify_only, options.upload_only)
    except (OSError, ValueError, KeyError, RuntimeError) as failure:
        print(str(failure), file=sys.stderr)
        sys.exit(1)
