"""Record the AP2 reference SDK's verdicts for the gateway's Checkout Receipts.

Run from the root of the AP2 v0.2.0 checkout
(commit b4587ac1d055888a73b4b21750973cffba961793). Install the pinned SDK
dependencies and place this script, signed.json and vectors.json there.

    PYTHONPATH=code/sdk/python python verify_receipts.py signed.json vectors.json > receipts.json

`signed.json` comes from sign-receipts.ts. `ReceiptClient.verify_receipt`
checks the JWS signature, validates the `CheckoutReceipt` model and checks
the mandate reference through a callback. Write the input fixture with one
verdict per receipt, three rejection controls and the key's RFC 7638
thumbprint from jwcrypto.
"""

import base64
import hashlib
import json
import sys

from ap2.sdk.mandate import MandateClient
from ap2.sdk.receipt_wrapper import ReceiptClient
from jwcrypto import jwk

AP2_COMMIT = 'b4587ac1d055888a73b4b21750973cffba961793'


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b'=').decode('ascii')


def flip_signature(receipt: str) -> str:
    header, payload, signature = receipt.split('.')
    padded = signature + '=' * (-len(signature) % 4)
    raw = bytearray(base64.urlsafe_b64decode(padded))
    raw[0] ^= 0x01
    return f'{header}.{payload}.{b64url(bytes(raw))}'


fixture = json.load(open(sys.argv[1]))
vectors = json.load(open(sys.argv[2]))['vectors']

# Pass the public key as a JWK for jwcrypto (AP2 issue #360).
public = {member: fixture['signingKey'][member] for member in ('kty', 'crv', 'x', 'y')}
key = jwk.JWK(**public)
other = jwk.JWK.generate(kty='EC', crv='P-256')

# Supply the reference callback explicitly (AP2 issue #367). It checks
# base64url SHA-256 digests of the mandate JWTs extracted by the SDK.
mandates = MandateClient()
known = {
    b64url(hashlib.sha256(mandates.get_closed_mandate_jwt(token).encode('ascii')).digest())
    for token in vectors.values()
}
client = ReceiptClient()


def verify(receipt: str, public_key: jwk.JWK = key, store=known.__contains__) -> dict:
    return dict(client.verify_receipt(receipt, public_key, store, is_payment_receipt=False))


success = fixture['receipts'][0]['receipt']
fixture['sdk'] = {
    'commit': AP2_COMMIT,
    'call': 'ReceiptClient.verify_receipt(is_payment_receipt=False)',
    'thumbprint': key.thumbprint(),
    'controls': {
        'alteredSignature': verify(flip_signature(success)),
        'otherKey': verify(success, public_key=other),
        'unknownReference': verify(success, store=lambda _reference: False),
    },
}
for entry in fixture['receipts']:
    entry['sdkVerdict'] = verify(entry['receipt'])
json.dump(fixture, sys.stdout, indent=2)
sys.stdout.write('\n')
