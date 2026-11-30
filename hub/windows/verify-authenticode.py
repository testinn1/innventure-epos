# Verifies a Windows executable's Authenticode signature:
#  1. the file's hash matches the hash that was signed,
#  2. the signed attributes carry the hash of that signed content,
#  3. the signer's key really signed those attributes,
#  4. each certificate in the chain was signed by the next, up to the root in the file.
import hashlib, sys, pefile
from asn1crypto import cms
from cryptography import x509
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, ec
path = sys.argv[1]
expected = sys.argv[2] if len(sys.argv) > 2 else None
results = []
data = open(path, 'rb').read()
pe = pefile.PE(data=data, fast_load=True)
sec = pe.OPTIONAL_HEADER.DATA_DIRECTORY[pefile.DIRECTORY_ENTRY['IMAGE_DIRECTORY_ENTRY_SECURITY']]
info = cms.ContentInfo.load(data[sec.VirtualAddress + 8: sec.VirtualAddress + sec.Size])
sd = info['content']
# 1. file hash
oh = pe.OPTIONAL_HEADER.get_file_offset()
csum = oh + 64
secdir = oh + (96 if pe.PE_TYPE == pefile.OPTIONAL_HEADER_MAGIC_PE else 112) + 8 * 4
h = hashlib.sha256(data[:csum] + data[csum + 4:secdir] + data[secdir + 8:sec.VirtualAddress] + data[sec.VirtualAddress + sec.Size:]).digest()
spc = sd['encap_content_info']['content']
spc_bytes = spc.contents  # the SpcIndirectDataContent SEQUENCE contents
from asn1crypto import core
# DigestInfo is the second element: SEQUENCE { algorithm, OCTET STRING digest }
digest_info = core.Sequence.load(spc.parsed[1].dump()) if hasattr(spc, 'parsed') else None
signed_digest = core.OctetString.load(digest_info[1].dump()).native
results.append(signed_digest == h)
print('1 file hash matches what was signed:', results[-1])
si = sd['signer_infos'][0]
attrs = {a['type'].native: a['values'][0] for a in si['signed_attrs']}
results.append(attrs['message_digest'].native == hashlib.sha256(spc_bytes).digest())
print('2 signed attributes cover that content:', results[-1])
certs = {c.chosen.serial_number: x509.load_der_x509_certificate(c.chosen.dump()) for c in sd['certificates']}
signer = certs[si['sid'].chosen['serial_number'].native]
signed_attrs = si['signed_attrs'].untag().dump()
sig = si['signature'].native
pub = signer.public_key()
try:
    if isinstance(pub, ec.EllipticCurvePublicKey): pub.verify(sig, signed_attrs, ec.ECDSA(hashes.SHA256()))
    else: pub.verify(sig, signed_attrs, padding.PKCS1v15(), hashes.SHA256())
    print('3 signer key signed it: True'); results.append(True)
except Exception as e: print('3 signer key signed it: False', e); results.append(False)
print('  signer:', signer.subject.rfc4514_string())
# 4. chain
cur = signer; ok = True; byname = {c.subject.rfc4514_string(): c for c in certs.values()}
while cur.issuer != cur.subject:
    parent = byname.get(cur.issuer.rfc4514_string())
    if not parent: print('  chain ends at', cur.issuer.rfc4514_string()); break
    try: cur.verify_directly_issued_by(parent)
    except Exception as e: ok = False; print('  chain break', e)
    print('  issued by:', parent.subject.rfc4514_string()); cur = parent
print('4 chain intact:', ok)
results.append(ok and cur.subject.rfc4514_string().endswith('O=Microsoft Corporation,C=US'))
if expected: results.append(f'CN={expected},' in signer.subject.rfc4514_string())
if not all(results):
    print('SIGNATURE CHECK FAILED'); sys.exit(1)
print('Signature OK')
