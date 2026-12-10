import subprocess,json,urllib.parse,re
import os; T=os.environ['TOKEN']; B='https://nfce-teste-sefaz.valentimm.workers.dev/'
UA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
def dv(k):
    w=2;s=0
    for c in reversed(k):
        s+=int(c)*w; w=2 if w==9 else w+1
    r=s%11; return '0' if r in(0,1) else str(11-r)
def key(uf): b=f'{uf}2612'+'11222333000181'+'65'+'001'+'000000123'+'1'+'12345678'; return b+dv(b)
S=[('PR','41','https://www.fazenda.pr.gov.br/nfce/qrcode?p={k}|3|1'),
('SP','35','https://www.nfce.fazenda.sp.gov.br/qrcode?p={k}|3|1'),
('MG','31','https://portalsped.fazenda.mg.gov.br/portalnfce/sistema/qrcode.xhtml?p={k}|3|1'),
('RJ','33','http://www4.fazenda.rj.gov.br/consultaNFCe/QRCode?p={k}|3|1'),
('RS','43','https://www.sefaz.rs.gov.br/NFCE/NFCE-COM.aspx?p={k}|3|1'),
('BA','29','http://nfe.sefaz.ba.gov.br/servicos/nfce/qrcode.aspx?p={k}|3|1'),
('GO','52','http://nfe.sefaz.go.gov.br/nfeweb/sites/nfce/danfeNFCe?p={k}|3|1'),
('DF','53','http://dec.fazenda.df.gov.br/ConsultarNFCe.aspx?p={k}|3|1'),
('PE','26','http://nfce.sefaz.pe.gov.br/nfce/consulta?p={k}|3|1')]
def cls(h):
    if 'TSPD' in h: return 'desafio F5/TSPD (JS)'
    if re.search('Request Rejected',h): return 'Request Rejected (WAF)'
    t=re.sub(r'<script.*?</script>|<style.*?</style>|<[^>]+>',' ',h,flags=re.S); t=re.sub(r'\s+',' ',t).strip()
    return 'pagina do portal: '+t[:140]
import sys
MODE=sys.argv[1]
for uf,c,tpl in S:
    u=tpl.format(k=key(c))
    r=subprocess.run(['curl','-sS','-m','25','-L','-A',UA,'-w','\n%{http_code}',u],capture_output=True,text=True)
    h,_,code=r.stdout.rpartition('\n'); loc=f'HTTP {code} {len(h)}B '+(cls(h) if code!='000' else r.stderr.strip()[:80])
    r=subprocess.run(['curl','-sS','-m','40','-G',B,'--data-urlencode','token='+T,'--data-urlencode','url='+u,'--data-urlencode','mode='+MODE],capture_output=True,text=True)
    try:
        d=json.loads(r.stdout); html=d.get('inicio_html_sem_scripts','')+(' TSPD' if d['marcadores']['desafio_F5_TSPD'] else '')+(' Request Rejected' if d['marcadores']['request_rejected'] else '')
        cf=f"HTTP {d.get('status')} {d.get('tamanho_bytes')}B "+(d.get('erro') or cls(html))
    except Exception as e: cf='erro '+r.stdout[:100]
    print(f'{uf}\n  LOCAL : {loc}\n  CLOUDF: {cf}')
