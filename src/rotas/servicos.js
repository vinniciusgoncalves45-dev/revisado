// ===============================================================
// Rotas dos servicos: historico e registro de um servico novo.
// ===============================================================
const express = require("express");
const { consultar, consultarUm, transacao } = require("../db/index.js");
const { veiculoDoUsuario } = require("./veiculos.js");

const rotas = express.Router();

// Colunas devolvidas nas listagens. A foto da nota fica de fora de
// proposito: ela e grande e so e buscada quando o usuario abre.
const COLUNAS_LISTA =
  "id, veiculo_id, item_id, descricao, data, km, valor, oficina, tem_nota, nota_nome, criado_em";

// Formatos aceitos para a foto da nota fiscal.
const FORMATOS_NOTA = ["image/jpeg", "image/png", "image/webp"];
const TAMANHO_MAXIMO_NOTA = 4 * 1024 * 1024; // 4 MB ja em base64

// A foto chega como data URL ("data:image/jpeg;base64,...").
// Conferimos o formato e o tamanho antes de gravar: sem isso,
// qualquer conteudo poderia ser enviado no lugar de uma imagem.
function validarNota(arquivo) {
  if (!arquivo) return { ok: true, arquivo: null };

  if (typeof arquivo !== "string") {
    return { ok: false, erro: "Arquivo da nota inválido." };
  }
  if (arquivo.length > TAMANHO_MAXIMO_NOTA) {
    return { ok: false, erro: "A foto da nota é muito grande. Tente tirar a foto de novo." };
  }

  const cabecalho = /^data:([a-z/+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(arquivo);
  if (!cabecalho) {
    return { ok: false, erro: "Arquivo da nota inválido." };
  }
  if (!FORMATOS_NOTA.includes(cabecalho[1])) {
    return { ok: false, erro: "A nota precisa ser uma imagem (JPG, PNG ou WEBP)." };
  }
  return { ok: true, arquivo };
}

// Historico do carro, com busca opcional por peca ou servico.
// A busca foi a ideia 21 do brainstorming: "quando troquei a correia?".
rotas.get("/:id/servicos", async (req, res) => {
  const veiculo = await veiculoDoUsuario(req.params.id, req.session.usuarioId);
  if (!veiculo) return res.status(404).json({ erro: "Veículo não encontrado." });

  const busca = (req.query.busca || "").trim();
  const servicos = busca
    ? await consultar(
        `SELECT ${COLUNAS_LISTA} FROM servicos
         WHERE veiculo_id = $1
           AND (descricao ILIKE $2 OR COALESCE(oficina, '') ILIKE $2)
         ORDER BY data DESC`,
        [veiculo.id, `%${busca}%`]
      )
    : await consultar(
        `SELECT ${COLUNAS_LISTA} FROM servicos WHERE veiculo_id = $1 ORDER BY data DESC`,
        [veiculo.id]
      );

  res.json(servicos);
});

// Registra um servico realizado.
//
// Aqui acontece o recalculo automatico que o fluxograma da etapa de
// Ideacao previa: ao gravar o servico, o item de manutencao
// correspondente passa a contar a partir desta quilometragem e desta
// data, e a quilometragem do carro e atualizada.
rotas.post("/:id/servicos", async (req, res) => {
  const veiculo = await veiculoDoUsuario(req.params.id, req.session.usuarioId);
  if (!veiculo) return res.status(404).json({ erro: "Veículo não encontrado." });

  const { item_id, descricao, data, km, valor, oficina, nota_nome, nota_arquivo } = req.body;

  if (!descricao || !String(descricao).trim()) {
    return res.status(400).json({ erro: "Informe o serviço realizado." });
  }
  if (!data) {
    return res.status(400).json({ erro: "Informe a data do serviço." });
  }
  const kmNum = Number(km);
  if (!Number.isFinite(kmNum) || kmNum < 0) {
    return res.status(400).json({ erro: "Quilometragem inválida." });
  }
  // O hodometro do carro nunca anda para tras. Se a quilometragem
  // informada for menor que a ultima registrada, e erro de digitacao.
  if (Math.round(kmNum) < veiculo.km_atual) {
    return res.status(400).json({
      erro: `A quilometragem não pode ser menor que a última registrada (${veiculo.km_atual.toLocaleString("pt-BR")} km). Confira o número no painel do carro.`,
    });
  }
  const valorNum = Number(valor) || 0;
  if (valorNum < 0) {
    return res.status(400).json({ erro: "O valor não pode ser negativo." });
  }

  // Foto da nota fiscal (opcional).
  const nota = validarNota(nota_arquivo);
  if (!nota.ok) {
    return res.status(400).json({ erro: nota.erro });
  }

  const resultado = await transacao(async (cliente) => {
    const { rows } = await cliente.query(
      `INSERT INTO servicos (veiculo_id, item_id, descricao, data, km, valor, oficina, tem_nota, nota_nome, nota_arquivo)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING ${COLUNAS_LISTA}`,
      [
        veiculo.id,
        item_id || null,
        String(descricao).trim(),
        data,
        Math.round(kmNum),
        valorNum,
        oficina ? String(oficina).trim() : null,
        Boolean(nota.arquivo),
        nota.arquivo ? String(nota_nome || "nota.jpg").slice(0, 160) : null,
        nota.arquivo,
      ]
    );
    const servico = rows[0];

    // Recalcula o proximo aviso do item.
    if (item_id) {
      await cliente.query(
        `UPDATE itens_manutencao SET km_ultima = $1, data_ultima = $2
         WHERE id = $3 AND veiculo_id = $4`,
        [Math.round(kmNum), data, item_id, veiculo.id]
      );
    }

    // Atualiza a quilometragem do carro, se o servico for mais recente.
    if (Math.round(kmNum) > veiculo.km_atual) {
      await cliente.query(
        "UPDATE veiculos SET km_atual = $1, km_atualizado_em = CURRENT_DATE WHERE id = $2",
        [Math.round(kmNum), veiculo.id]
      );
    }

    return servico;
  });

  res.status(201).json(resultado);
});

// Abre a foto da nota fiscal de um servico.
// A imagem e devolvida como arquivo de verdade, e nao como base64,
// para o navegador conseguir exibir direto numa aba nova.
rotas.get("/:id/servicos/:servicoId/nota", async (req, res) => {
  const veiculo = await veiculoDoUsuario(req.params.id, req.session.usuarioId);
  if (!veiculo) return res.status(404).json({ erro: "Veículo não encontrado." });

  const servico = await consultarUm(
    "SELECT nota_arquivo FROM servicos WHERE id = $1 AND veiculo_id = $2",
    [req.params.servicoId, veiculo.id]
  );
  if (!servico || !servico.nota_arquivo) {
    return res.status(404).json({ erro: "Este serviço não tem nota anexada." });
  }

  const partes = /^data:([a-z/+-]+);base64,(.+)$/.exec(servico.nota_arquivo);
  if (!partes) return res.status(404).json({ erro: "Nota indisponível." });

  res.type(partes[1]).send(Buffer.from(partes[2], "base64"));
});

// Exclui um servico do historico.
rotas.delete("/:id/servicos/:servicoId", async (req, res) => {
  const veiculo = await veiculoDoUsuario(req.params.id, req.session.usuarioId);
  if (!veiculo) return res.status(404).json({ erro: "Veículo não encontrado." });
  await consultar("DELETE FROM servicos WHERE id = $1 AND veiculo_id = $2", [
    req.params.servicoId,
    veiculo.id,
  ]);
  res.json({ ok: true });
});

module.exports = { rotas };
