# Teste: a Sefaz aceita acessos vindos da Cloudflare?

Branch de teste (não mexe na `main`, no Railway nem no app). Sem banco D1.

- `worker.js`: Worker temporário `nfce-teste-sefaz` (já apagado da conta Cloudflare). Baixa uma URL de portal fiscal
  com o mesmo User-Agent do spider e devolve status, tamanho, marcadores dos seletores e o início do HTML.
- `testar_portais.py`: compara o acesso local (curl) com o acesso pelo Worker, usando chaves fictícias com dígito verificador válido.
- `RESULTADO.md`: o que foi observado.
