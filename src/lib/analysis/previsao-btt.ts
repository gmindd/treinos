// Motor de previsão BTT (brief §7.2), funções puras.
// Estimador A: velocidade empírica por segmento (mesmo troço geográfico → mesma classe de
// declive → classes vizinhas → B). Estimador B: física calibrada com a relação FC → W do
// Zwift e um Crr efetivo por classe. Combinação pela cobertura de A.
import {
  casarTroco,
  estatisticasTroco,
  grelhaDistancia,
  indiceEspacial,
  rotuloClasse,
  segmentar,
  sinuosidadeTroco,
  type Grelha,
  type OpcoesGrelha,
  type Segmento,
  type StreamsBtt,
} from "./btt";
import { diasDesde, ganhoProjetado, gerador, percentil, pesoRecencia, reamostragens, resumoTempos } from "./estatistica";
import { mediana } from "./series";
import { relacaoFcPotencia, tendencia, type JanelaPotencia } from "./zwift";

export type ParametrosBtt = OpcoesGrelha & {
  classes: number[];
  segmentoMinM: number;
  fcEsforcoMin: number;
  fcEsforcoLimiar: number;
  fracAcimaLimiar: number;
  fracVoltaEsforco: number;
  excluirZ1: boolean;
  fcZ1Max: number;
  sportTypesExcluidos: string[];
  bufferM: number;
  sobreposicao: number;
  pesoMesmoTroco: number;
  meiaVidaDias: number;
  eta: number;
  rho: number;
  cda: number;
  zwiftSemanas: number;
  fcArranque: number;
  kmArranque: number;
  divergencia: number;
  fcProvaDefault: number;
  semanasTendencia: number;
  tauSemanas: number;
  ganhoMax: number;
  bootstrapN: number;
  marcoSubidaMin: number;
  declSubidaMin: number;
  /** Grupos de sinuosidade dentro de cada classe de declive (1 = sem fator de terreno). */
  gruposSinuosidade: number;
  /**
   * Peso pela distância da volta face à prova (em km-esforço): gaussiana no logaritmo da
   * razão; com 1,5, uma volta 1,5× mais longa (ou mais curta) pesa 61%, 2× pesa 23%.
   */
  razaoDistancia: number;
  /** Peso pela posição no esforço: desvio-padrão do km-esforço já feito, em fração da prova. */
  desvioPosicao: number;
  /**
   * Incerteza do terreno (desvio-padrão relativo) nos segmentos que nunca fizeste: o piso
   * não se vê no GPS. Nos backtests o plano e as descidas erraram ±10% e as subidas ±2%.
   */
  incertezaPlanoDescida: number;
  incertezaSubida: number;
  /** Trechos equivalentes nos treinos (comparação setor a setor com a edição de referência). */
  equivalentes: OpcoesEquivalentes;
};

const G = 9.81;

export type VoltaBtt = {
  id: number;
  data: string;
  nome: string;
  sportType: string | null;
  comCriancas: boolean;
  duracaoMovimentoS: number;
  grelha: Grelha;
  segmentos: Segmento[];
  fcMedia: number | null;
  /** Fração do tempo em movimento acima de `fcEsforcoMin`. */
  fracEsforco: number;
  excluida: string | null;
  descidasValidas: boolean;
  temGps: boolean;
};

export type SessaoZwift = { id: number; data: string; janelas: JanelaPotencia[] };

export function prepararVolta(
  info: Omit<VoltaBtt, "grelha" | "segmentos" | "fcMedia" | "fracEsforco" | "excluida" | "descidasValidas" | "temGps">,
  s: StreamsBtt,
  p: ParametrosBtt,
): VoltaBtt | null {
  const g = grelhaDistancia(s, p);
  if (!g) return null;
  const segmentos = segmentar(g, p.classes, p.segmentoMinM, p.fcEsforcoLimiar);
  const toda = estatisticasTroco(g, 0, g.d.length - 1, p.fcEsforcoMin);
  let excluida: string | null = null;
  if (info.sportType && p.sportTypesExcluidos.includes(info.sportType)) excluida = `Outra bicicleta (${info.sportType})`;
  else if (toda.fcMedia == null) excluida = "Sem FC";
  else if (p.excluirZ1 && toda.fcMedia <= p.fcZ1Max) excluida = "FC média em Z1";
  return {
    ...info,
    grelha: g,
    segmentos,
    fcMedia: toda.fcMedia,
    fracEsforco: toda.fracAcima,
    excluida,
    descidasValidas: !info.comCriancas && toda.fracAcima >= p.fracVoltaEsforco,
    temGps: g.lat.some((x) => x != null),
  };
}

/** Filtro de esforço (regra central do §7.2). */
function trocoValido(
  t: { v: number | null; tempoMovS: number; fcMedia: number | null; fracAcima: number; gpsSuspeito?: boolean },
  declive: number,
  volta: VoltaBtt,
  p: ParametrosBtt,
) {
  if (t.v == null || t.tempoMovS < 10 || t.gpsSuspeito) return false;
  if (declive >= -0.01) return (t.fcMedia ?? 0) >= p.fcEsforcoMin && t.fracAcima >= p.fracAcimaLimiar;
  return volta.descidasValidas;
}

// ---------------------------------------------------------------------------
// Preparação (independente da data de corte)
// ---------------------------------------------------------------------------

/** `pos`: km-esforço já feito na volta no início do troço (cansaço). */
type Contrib = { volta: number; pace: number; peso: number; fc: number | null; sin: number | null; pos: number };

export type Preparacao = {
  alvo: VoltaBtt;
  voltas: VoltaBtt[];
  /** Nível 1: o mesmo troço geográfico noutras voltas, por segmento-alvo. */
  mesmoTroco: Contrib[][];
  /** Nível 2: segmentos válidos por classe de declive. */
  porClasse: Contrib[][];
};

export function preparar(alvo: VoltaBtt, voltas: VoltaBtt[], p: ParametrosBtt): Preparacao {
  const usaveis = voltas.filter((v) => !v.excluida);
  const latRef = alvo.grelha.lat.find((x) => x != null) ?? 41.7;
  const mesmoTroco: Contrib[][] = alvo.segmentos.map(() => []);
  const porClasse: Contrib[][] = Array.from({ length: p.classes.length + 1 }, () => []);
  usaveis.forEach((v, iv) => {
    for (const s of v.segmentos) {
      if (trocoValido(s, s.declive, v, p)) {
        porClasse[s.classe].push({ volta: iv, pace: s.tempoMovS / s.comp, peso: s.comp, fc: s.fcMedia, sin: s.sinuosidade, pos: s.kmEsforcoIni });
      }
    }
    if (!v.temGps || !alvo.temGps) return;
    const indice = indiceEspacial(v.grelha, p.bufferM, latRef);
    alvo.segmentos.forEach((sa, k) => {
      const c = casarTroco(alvo.grelha, sa.i0, sa.i1, indice, p.bufferM, p.sobreposicao);
      if (!c) return;
      const t = estatisticasTroco(v.grelha, c.j0, c.j1, p.fcEsforcoLimiar);
      if (t.comp > 0 && trocoValido(t, sa.declive, v, p)) {
        mesmoTroco[k].push({
          volta: iv,
          pace: t.tempoMovS / t.comp,
          peso: t.comp * p.pesoMesmoTroco,
          fc: t.fcMedia,
          sin: null,
          pos: v.grelha.kmEsforco[c.j0],
        });
      }
    });
  });
  return { alvo, voltas: usaveis, mesmoTroco, porClasse };
}

// ---------------------------------------------------------------------------
// Fator de terreno: grupos de sinuosidade
// ---------------------------------------------------------------------------

/**
 * Limites dos grupos de sinuosidade: quantis dos segmentos válidos das voltas anteriores a
 * `ate` (com 3 grupos, cada um tem um terço dos segmentos). Vêm dos dados, não de afinação.
 */
function limitesSinuosidade(prep: Preparacao, ate: string, p: ParametrosBtt): number[] {
  if (p.gruposSinuosidade <= 1) return [];
  const xs = prep.porClasse
    .flat()
    .filter((c) => c.sin != null && prep.voltas[c.volta].data < ate)
    .map((c) => c.sin as number);
  if (xs.length < 3 * p.gruposSinuosidade) return [];
  return Array.from({ length: p.gruposSinuosidade - 1 }, (_, i) => percentil(xs, (i + 1) / p.gruposSinuosidade));
}

function grupoSinuosidade(sin: number | null, limites: number[]): number | null {
  if (sin == null || limites.length === 0) return null;
  return limites.filter((l) => sin > l).length;
}

// ---------------------------------------------------------------------------
// Estimador A
// ---------------------------------------------------------------------------

type SegA = { v: number | null; nivel: 1 | 2 | 3 | 4; fc: number | null; n: number };

/**
 * Semelhança de esforço entre um troço de treino e um segmento da prova: a volta tem de
 * ter uma distância parecida (fazer 40 km a fundo não é fazer 80) e o troço tem de estar
 * num ponto parecido do esforço (os planos depois de partir o motor nas subidas são
 * mais lentos). Tudo em km-esforço; mínimo 0,001 para os níveis seguintes não sumirem.
 */
export function semelhancaEsforco(totalVolta: number, posVolta: number, totalProva: number, posProva: number, p: ParametrosBtt) {
  // razaoDistancia ≤ 1 ou desvioPosicao ≤ 0 desligam cada uma das partes.
  const z1 = p.razaoDistancia > 1 ? Math.log(Math.max(totalVolta, 0.1) / Math.max(totalProva, 0.1)) / Math.log(p.razaoDistancia) : 0;
  const z2 = p.desvioPosicao > 0 ? (posVolta - posProva) / Math.max(1, p.desvioPosicao * totalProva) : 0;
  return Math.max(0.001, Math.exp(-0.5 * z1 * z1)) * Math.max(0.001, Math.exp(-0.5 * z2 * z2));
}

function estimadorA(prep: Preparacao, ate: string, p: ParametrosBtt, limites: number[], contagens?: number[]) {
  const totalProva = prep.alvo.grelha.kmEsforco[prep.alvo.grelha.kmEsforco.length - 1];
  const totais = prep.voltas.map((v) => v.grelha.kmEsforco[v.grelha.kmEsforco.length - 1]);
  let posProva = 0;
  const peso = (c: Contrib) => {
    const v = prep.voltas[c.volta];
    if (v.data >= ate) return 0;
    return (
      c.peso *
      pesoRecencia(diasDesde(v.data, ate), p.meiaVidaDias) *
      semelhancaEsforco(totais[c.volta], c.pos, totalProva, posProva, p) *
      (contagens ? contagens[c.volta] : 1)
    );
  };
  const juntar = (cs: Contrib[]) => {
    let sw = 0;
    let sp = 0;
    let swf = 0;
    let sf = 0;
    let n = 0;
    for (const c of cs) {
      const w = peso(c);
      if (w <= 0) continue;
      sw += w;
      sp += w * c.pace;
      n++;
      if (c.fc != null) {
        swf += w;
        sf += w * c.fc;
      }
    }
    return sw > 0 ? { v: sw / sp, fc: swf > 0 ? sf / swf : null, n, sw } : null;
  };
  // Dentro de uma classe de declive, só os segmentos do mesmo grupo de sinuosidade do
  // segmento-alvo; se o grupo não tiver dados, a classe toda.
  const doGrupo = (cs: Contrib[], g: number | null) => {
    if (g == null) return cs;
    const f = cs.filter((c) => grupoSinuosidade(c.sin, limites) === g);
    return juntar(f) ? f : cs;
  };
  const porSeg: SegA[] = prep.alvo.segmentos.map((s, k) => {
    posProva = s.kmEsforcoIni;
    const g = grupoSinuosidade(s.sinuosidade, limites);
    const c1 = juntar(prep.mesmoTroco[k]);
    const c12 = juntar([...prep.mesmoTroco[k], ...doGrupo(prep.porClasse[s.classe], g)]);
    if (c12) return { v: c12.v, nivel: c1 ? 1 : 2, fc: c12.fc, n: c12.n };
    for (const off of [1, 2]) {
      const viz = juntar(doGrupo([...(prep.porClasse[s.classe - off] ?? []), ...(prep.porClasse[s.classe + off] ?? [])], g));
      if (viz) return { v: viz.v, nivel: 3, fc: viz.fc, n: viz.n };
    }
    return { v: null, nivel: 4, fc: null, n: 0 };
  });
  const total = prep.alvo.segmentos.reduce((t, s) => t + s.comp, 0);
  const coberto = prep.alvo.segmentos.reduce((t, s, k) => t + (porSeg[k].nivel <= 2 ? s.comp : 0), 0);
  return { porSeg, cobertura: total > 0 ? coberto / total : 0 };
}

// ---------------------------------------------------------------------------
// Estimador B (física)
// ---------------------------------------------------------------------------

export type Relacao = { alfa: number; beta: number; n: number; r2: number; gamaW: [number, number] };

/**
 * Controlo de qualidade da relação FC → W: poucas janelas, declive fora do fisiológico ou
 * r² quase nulo dão potências absurdas (ex.: 4 janelas com β = 0,006 → 4700 W a 165 bpm).
 */
export const RELACAO_MIN = { janelas: 5, r2: 0.3, betaMin: 0.1, betaMax: 1 };

function relacaoAte(zwift: SessaoZwift[], ate: string, semanas: number, contagens?: number[]): Relacao | null {
  const js: JanelaPotencia[] = [];
  zwift.forEach((z, i) => {
    const idade = diasDesde(z.data, ate);
    if (idade <= 0 || idade > semanas * 7) return;
    const c = contagens ? contagens[i] : 1;
    for (let k = 0; k < c; k++) js.push(...z.janelas);
  });
  const r = relacaoFcPotencia(js);
  if (!r || r.n < RELACAO_MIN.janelas || r.r2 < RELACAO_MIN.r2 || r.beta < RELACAO_MIN.betaMin || r.beta > RELACAO_MIN.betaMax) return null;
  return { alfa: r.alfa, beta: r.beta, n: r.n, r2: r.r2, gamaW: r.gamaW };
}

const potencia = (r: Relacao, fc: number) => Math.max(0, (fc - r.alfa) / r.beta);

/** Velocidade (m/s) que a potência P mantém: P·η = v·m·g·(sin θ + Crr·cos θ) + ½·ρ·CdA·v³. */
export function velocidadeFisica(P: number, declive: number, crr: number, massa: number, p: Pick<ParametrosBtt, "eta" | "rho" | "cda">) {
  const th = Math.atan(declive);
  const f = (v: number) => v * massa * G * (Math.sin(th) + crr * Math.cos(th)) + 0.5 * p.rho * p.cda * v ** 3 - p.eta * P;
  let lo = 0.3;
  let hi = 30;
  if (f(lo) >= 0) return lo;
  if (f(hi) <= 0) return hi;
  for (let i = 0; i < 60; i++) {
    const m = (lo + hi) / 2;
    if (f(m) > 0) hi = m;
    else lo = m;
  }
  return (lo + hi) / 2;
}

/** Crr efetivo que reproduz a velocidade real com a potência estimada pela FC. */
function crrEfetivo(P: number, v: number, declive: number, massa: number, p: ParametrosBtt) {
  const th = Math.atan(declive);
  return (p.eta * P / v - massa * G * Math.sin(th) - 0.5 * p.rho * p.cda * v ** 2) / (massa * G * Math.cos(th));
}

function medianaPonderada(xs: { x: number; w: number }[]): number | null {
  const o = xs.filter((a) => a.w > 0 && Number.isFinite(a.x)).sort((a, b) => a.x - b.x);
  const total = o.reduce((t, a) => t + a.w, 0);
  if (total <= 0) return null;
  let acc = 0;
  for (const a of o) {
    acc += a.w;
    if (acc >= total / 2) return a.x;
  }
  return o[o.length - 1].x;
}

/**
 * Crr efetivo por classe de declive. Calibra nas edições anteriores do mesmo percurso
 * (`refIds`) quando existem antes da data de corte; senão em todos os segmentos válidos
 * das voltas anteriores. Cada volta usa a relação FC → W do Zwift da sua data.
 */
function calibrar(
  prep: Preparacao,
  zwift: SessaoZwift[],
  ate: string,
  refIds: number[],
  massa: (data: string) => number,
  p: ParametrosBtt,
  limites: number[],
  contagensVoltas?: number[],
  contagensZwift?: number[],
) {
  const doPercurso = prep.voltas.map((v, i) => ({ v, i })).filter(({ v }) => refIds.includes(v.id) && v.data < ate);
  const fonte = doPercurso.length ? doPercurso : prep.voltas.map((v, i) => ({ v, i })).filter(({ v }) => v.data < ate);
  const porClasse: { x: number; w: number; g: number | null }[][] = Array.from({ length: p.classes.length + 1 }, () => []);
  const cache = new Map<string, Relacao | null>();
  let usadas = 0;
  for (const { v, i } of fonte) {
    const c = contagensVoltas ? contagensVoltas[i] : 1;
    if (c <= 0) continue;
    if (!cache.has(v.data)) cache.set(v.data, relacaoAte(zwift, v.data, p.zwiftSemanas, contagensZwift));
    const rel = cache.get(v.data);
    if (!rel) continue;
    usadas++;
    const m = massa(v.data);
    const rec = pesoRecencia(diasDesde(v.data, ate), p.meiaVidaDias);
    for (const s of v.segmentos) {
      if (s.v == null || s.fcMedia == null) continue;
      if (!doPercurso.length && !trocoValido(s, s.declive, v, p)) continue;
      const crr = crrEfetivo(potencia(rel, s.fcMedia), s.v, s.declive, m, p);
      porClasse[s.classe].push({ x: Math.max(-0.3, Math.min(0.8, crr)), w: s.comp * rec * c, g: grupoSinuosidade(s.sinuosidade, limites) });
    }
  }
  const crr = porClasse.map((xs) => medianaPonderada(xs));
  // Classes sem dados: a classe mais próxima que tenha.
  const preenchido = crr.map((x, c) => {
    if (x != null) return x;
    for (let off = 1; off < crr.length; off++) {
      const viz = crr[c - off] ?? crr[c + off];
      if (viz != null) return viz;
    }
    return null;
  });
  // Crr por classe e grupo de sinuosidade (sem dados no grupo: o da classe).
  const porGrupo = porClasse.map((xs, c) =>
    Array.from({ length: Math.max(1, limites.length + 1) }, (_, g) => medianaPonderada(xs.filter((x) => x.g === g)) ?? preenchido[c]),
  );
  return { crr: preenchido, porGrupo, fonte: doPercurso.length ? "percurso" : "voltas", voltas: usadas };
}

// ---------------------------------------------------------------------------
// Previsão
// ---------------------------------------------------------------------------

export type Perfil = { nome: string; fc: (number | null)[] };

/** Perfis de FC: o da edição de referência ("como em 2026") e o de arranque controlado. */
export function perfisPacing(alvo: VoltaBtt, p: ParametrosBtt, nomeRef: string): Perfil[] {
  const ref = alvo.segmentos.map((s) => s.fcMedia ?? p.fcProvaDefault);
  return [
    { nome: nomeRef, fc: ref },
    {
      nome: `Arranque controlado (≤ ${p.fcArranque} bpm até ao km ${p.kmArranque})`,
      fc: alvo.segmentos.map((s, k) => (s.dIni < p.kmArranque * 1000 ? Math.min(ref[k], p.fcArranque) : ref[k])),
    },
  ];
}

type Calculo = {
  tA: number | null;
  /** A sem o ajuste ao perfil de FC (diagnóstico). */
  tABruto: number | null;
  tB: number | null;
  tempoS: number | null;
  porSeg: { tA: number | null; tB: number | null; t: number | null; nivel: number }[];
};

function calcularCenario(
  prep: Preparacao,
  a: ReturnType<typeof estimadorA>,
  rel: Relacao | null,
  crr: (number | null)[][],
  limites: number[],
  massa: number,
  perfil: Perfil,
  multP: number,
  p: ParametrosBtt,
): Calculo {
  const segs = prep.alvo.segmentos;
  const vB = (k: number, fc: number, mult = multP) => {
    const c = crr[segs[k].classe][grupoSinuosidade(segs[k].sinuosidade, limites) ?? 0] ?? crr[segs[k].classe][0];
    if (!rel || c == null) return null;
    return velocidadeFisica(potencia(rel, fc) * mult, segs[k].declive, c, massa, p);
  };
  let tA = 0;
  let tB = 0;
  let tABruto = 0;
  let aCompleto = true;
  let bCompleto = !!rel;
  const parciais = segs.map((s, k) => {
    const fc = perfil.fc[k] ?? p.fcProvaDefault;
    const b = vB(k, fc);
    const sa = a.porSeg[k];
    let va: number | null = sa.v;
    tABruto += s.comp / (sa.v ?? b ?? Infinity);
    // A vem de segmentos em esforço com outra FC: ajusta-se ao perfil pela sensibilidade do
    // modelo físico (só em plano e subida; nas descidas manda a técnica).
    if (va != null && s.declive >= -0.01 && sa.fc != null && b != null) {
      const bDados = vB(k, sa.fc, 1);
      if (bDados) va *= b / bDados;
    }
    if (va == null) va = b;
    const tAk = va ? s.comp / va : null;
    const tBk = b ? s.comp / b : null;
    if (tAk == null) aCompleto = false;
    else tA += tAk;
    if (tBk == null) bCompleto = false;
    else tB += tBk;
    return { tA: tAk, tB: tBk, nivel: sa.nivel };
  });
  const tAf = aCompleto ? tA : null;
  const tBf = bCompleto ? tB : null;
  const wA = tBf == null ? 1 : tAf == null ? 0 : a.cobertura;
  const tempoS = tAf == null && tBf == null ? null : wA * (tAf ?? 0) + (1 - wA) * (tBf ?? 0);
  return {
    tA: tAf,
    tABruto: Number.isFinite(tABruto) ? tABruto : null,
    tB: tBf,
    tempoS,
    porSeg: parciais.map((x) => ({
      ...x,
      t: x.tA == null && x.tB == null ? null : wA * (x.tA ?? x.tB ?? 0) + (1 - wA) * (x.tB ?? x.tA ?? 0),
    })),
  };
}

/** Tendência da potência a 160 bpm no Zwift → ganho relativo projetado até à prova. */
function ganhoPotencia(zwift: SessaoZwift[], ate: string, dataProva: string, p: ParametrosBtt) {
  const pontos = zwift
    .filter((z) => z.data < ate && diasDesde(z.data, ate) <= p.semanasTendencia * 7)
    .map((z) => ({ data: z.data, r: relacaoFcPotencia(z.janelas) }))
    .filter((x) => x.r && !x.r.w160bpm.extrapolado)
    .map((x) => ({ data: x.data, valor: x.r!.w160bpm.valor }));
  const semanas = Math.max(0, diasDesde(ate, dataProva) / 7);
  if (pontos.length < 4) return { central: 0, baixo: 0, alto: 0, pontos, tendencia: null, semanas };
  const t = tendencia(pontos, true);
  const ref = mediana(pontos.slice(-3).map((x) => x.valor));
  const g = (d: number | null | undefined) => ganhoProjetado(d != null && ref > 0 ? d / ref : 0, semanas, p.tauSemanas, p.ganhoMax);
  return {
    central: g(t.declivePorSemana),
    baixo: t.ic95 ? g(t.ic95[0]) : g(t.declivePorSemana),
    alto: t.ic95 ? g(t.ic95[1]) : g(t.declivePorSemana),
    pontos,
    tendencia: { veredicto: t.veredicto, declivePorSemana: t.declivePorSemana, ic95: t.ic95 },
    semanas,
  };
}

/** Subida mais importante do percurso (maior desnível em segmentos seguidos ≥ `declSubidaMin`). */
function maiorSubida(alvo: VoltaBtt, p: ParametrosBtt) {
  let melhor: { k0: number; k1: number; desnivel: number } | null = null;
  let k0 = -1;
  const segs = alvo.segmentos;
  for (let k = 0; k <= segs.length; k++) {
    const sobe = k < segs.length && segs[k].declive >= p.declSubidaMin;
    if (sobe && k0 < 0) k0 = k;
    if (!sobe && k0 >= 0) {
      const desnivel = segs.slice(k0, k).reduce((t, s) => t + s.declive * s.comp, 0);
      if (!melhor || desnivel > melhor.desnivel) melhor = { k0, k1: k - 1, desnivel };
      k0 = -1;
    }
  }
  return melhor;
}

export type OpcoesPrevisaoBtt = {
  ate: string;
  dataProva: string;
  alvoS: number | null;
  perfis: Perfil[];
  /** Edições anteriores do mesmo percurso (calibração do B). */
  refIds: number[];
  /**
   * Edição de referência: tempo em movimento do Strava (resumo do aparelho) e tempos por
   * segmento medidos nos streams. Os dois não coincidem (o aparelho conta como movimento
   * troços lentos que os streams marcam como paragem), por isso os resultados passam a
   * "segundos do Strava" com o fator tempoS / Σ porSeg desta edição.
   */
  referencia: { tempoS: number; porSeg: number[] } | null;
  massa: (data: string) => number;
  bootstrap: boolean;
  /** Sem referência: fator streams → tempo em movimento do Strava (mediana das voltas recentes). */
  fatorMovimento?: number;
};

export function preverBtt(prep: Preparacao, zwift: SessaoZwift[], o: OpcoesPrevisaoBtt, p: ParametrosBtt) {
  const falta: string[] = [];
  const avisos: string[] = [];
  const limites = limitesSinuosidade(prep, o.ate, p);
  const a = estimadorA(prep, o.ate, p, limites);
  const rel = relacaoAte(zwift, o.ate, p.zwiftSemanas);
  if (!rel) falta.push(`Estimador B: sem relação FC → W do Zwift nas ${p.zwiftSemanas} semanas anteriores.`);
  const cal = calibrar(prep, zwift, o.ate, o.refIds, o.massa, p, limites);
  if (rel && cal.crr.every((x) => x == null)) falta.push("Estimador B: nenhuma volta para calibrar o Crr (sem Zwift na altura).");
  const massa = o.massa(o.ate);
  const ganho = ganhoPotencia(zwift, o.ate, o.dataProva, p);
  const ref = o.referencia;
  const somaRef = ref ? ref.porSeg.reduce((t, x) => t + x, 0) : 0;
  const fator = ref && somaRef > 0 ? ref.tempoS / somaRef : (o.fatorMovimento ?? 1);
  const S = (x: number | null | undefined) => (x == null ? null : x * fator);

  const cenarios = o.perfis.map((perfil) => {
    const hoje = calcularCenario(prep, a, rel, cal.porGrupo, limites, massa, perfil, 1, p);
    const proj = calcularCenario(prep, a, rel, cal.porGrupo, limites, massa, perfil, 1 + ganho.central, p);
    return { nome: perfil.nome, hoje, projecao: proj };
  });
  const principal = cenarios[0];
  if (principal.hoje.tempoS == null) falta.push("Estimador A: há segmentos sem dados e o B não está disponível.");
  const segsSemDados = a.porSeg.filter((s) => s.nivel === 4).length;
  if (segsSemDados) avisos.push(`${segsSemDados} segmentos sem dados empíricos (usam o estimador B).`);
  const { tA, tB } = principal.hoje;
  if (tA != null && tB != null && Math.abs(tA - tB) / Math.min(tA, tB) > p.divergencia) {
    avisos.push(`Os estimadores A e B divergem ${Math.round((Math.abs(tA - tB) / Math.min(tA, tB)) * 100)}%.`);
  }

  // Bootstrap por sessão (voltas e sessões Zwift).
  let hoje = null;
  let projecao = null;
  if (principal.hoje.tempoS != null && o.alvoS != null && o.bootstrap) {
    const cv = reamostragens(prep.voltas.length, p.bootstrapN, 7);
    const cz = reamostragens(zwift.length, p.bootstrapN, 11);
    // Terreno: nos segmentos sem dados do mesmo troço (nível > 1), um erro comum a todo o
    // percurso (o piso é o mesmo de ponta a ponta), separado para subidas e plano/descidas.
    let tPlanoDescida = 0;
    let tSubida = 0;
    prep.alvo.segmentos.forEach((s, k) => {
      const t = principal.hoje.porSeg[k].t ?? 0;
      if (a.porSeg[k].nivel === 1) return;
      if (s.declive > 0.01) tSubida += t;
      else tPlanoDescida += t;
    });
    const rnd = gerador(13);
    const normal = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
    const xs: number[] = [];
    for (let i = 0; i < p.bootstrapN; i++) {
      const aa = estimadorA(prep, o.ate, p, limites, cv[i]);
      const rr = relacaoAte(zwift, o.ate, p.zwiftSemanas, cz[i]);
      const cc = calibrar(prep, zwift, o.ate, o.refIds, o.massa, p, limites, cv[i], cz[i]);
      const r = calcularCenario(prep, aa, rr, cc.porGrupo, limites, massa, o.perfis[0], 1, p);
      const terreno = normal() * p.incertezaPlanoDescida * tPlanoDescida + normal() * p.incertezaSubida * tSubida;
      if (r.tempoS != null) xs.push((r.tempoS + terreno) * fator);
    }
    const h = resumoTempos(xs, o.alvoS);
    const pr = resumoTempos(xs.map((x) => (x * (principal.projecao.tempoS ?? x)) / (principal.hoje.tempoS ?? x)), o.alvoS);
    if (h) hoje = { ...h, centralS: principal.hoje.tempoS * fator };
    if (pr && principal.projecao.tempoS != null) projecao = { ...pr, centralS: principal.projecao.tempoS * fator };
  }

  // Tabela por segmento (em segundos do Strava): referência · previsto · necessário para o
  // alvo. O necessário mantém as descidas e distribui a poupança pelo plano e pelas subidas.
  const refSeg = ref ? ref.porSeg.map((x) => x * fator) : null;
  let necessario: (number | null)[] | null = null;
  if (ref && refSeg && o.alvoS != null) {
    const desc = prep.alvo.segmentos.reduce((t, s, k) => t + (s.declive < -0.01 ? refSeg[k] : 0), 0);
    const k = ref.tempoS - desc > 0 ? (o.alvoS - desc) / (ref.tempoS - desc) : 1;
    necessario = prep.alvo.segmentos.map((s, i) => (s.declive < -0.01 ? refSeg[i] : refSeg[i] * k));
  } else if (o.alvoS != null && principal.hoje.tempoS != null) {
    // Sem tempos de referência (GPX sem horas): a meta distribui-se na proporção do previsto.
    const k = o.alvoS / (principal.hoje.tempoS * fator);
    necessario = principal.hoje.porSeg.map((x) => (x.t != null ? x.t * fator * k : null));
  }
  const segmentos = prep.alvo.segmentos.map((s, k) => ({
    dIni: s.dIni,
    comp: s.comp,
    declive: s.declive,
    classe: rotuloClasse(s.classe, p.classes),
    classeIdx: s.classe,
    nivel: a.porSeg[k].nivel,
    referenciaS: refSeg ? refSeg[k] : null,
    previstoS: S(principal.hoje.porSeg[k].t),
    necessarioS: necessario ? necessario[k] : null,
    fcPerfil: o.perfis[0].fc[k],
    pontos: [s.i0, s.i1] as [number, number],
  }));

  const sub = maiorSubida(prep.alvo, p);
  const marco = sub
    ? {
        dIni: prep.alvo.segmentos[sub.k0].dIni,
        comp: prep.alvo.segmentos.slice(sub.k0, sub.k1 + 1).reduce((t, s) => t + s.comp, 0),
        desnivel: sub.desnivel,
        referenciaS: refSeg ? refSeg.slice(sub.k0, sub.k1 + 1).reduce((t, x) => t + x, 0) : null,
        previstoS: principal.hoje.porSeg.slice(sub.k0, sub.k1 + 1).reduce((t, x) => t + (x.t ?? 0), 0) * fator,
        alvoS: p.marcoSubidaMin > 0 ? p.marcoSubidaMin * 60 : null,
      }
    : null;

  const progresso =
    // Só faz sentido quando a meta é mais rápida do que a referência.
    ref && o.alvoS != null && principal.hoje.tempoS != null && ref.tempoS > o.alvoS
      ? (ref.tempoS - principal.hoje.tempoS * fator) / (ref.tempoS - o.alvoS)
      : null;

  return {
    suficiente: principal.hoje.tempoS != null,
    falta,
    avisos,
    ate: o.ate,
    cobertura: a.cobertura,
    niveis: [1, 2, 3, 4].map((n) => a.porSeg.filter((s) => s.nivel === n).length),
    relacao: rel,
    calibracao: { fonte: cal.fonte, voltas: cal.voltas, crr: cal.crr.map((c, i) => ({ classe: rotuloClasse(i, p.classes), crr: c })) },
    massaKg: massa,
    ganho,
    fatorMovimento: fator,
    terreno: { limitesSinuosidade: limites },
    cenarios: cenarios.map((c) => ({
      nome: c.nome,
      hojeS: S(c.hoje.tempoS),
      projecaoS: S(c.projecao.tempoS),
      aS: S(c.hoje.tA),
      aBrutoS: S(c.hoje.tABruto),
      bS: S(c.hoje.tB),
    })),
    hoje,
    projecao,
    segmentos,
    marco,
    progresso,
    dados: { voltas: prep.voltas.filter((v) => v.data < o.ate).length, zwift: zwift.filter((z) => z.data < o.ate).length },
  };
}

export type PrevisaoBtt = ReturnType<typeof preverBtt>;

/**
 * Fator entre o tempo em movimento do Strava (resumo do aparelho) e o medido nos streams,
 * mediana das últimas `n` voltas válidas antes de `ate` (1 sem dados).
 */
export function fatorMovimentoMediano(voltas: VoltaBtt[], ate: string, n = 20): number {
  const fs = voltas
    .filter((v) => !v.excluida && v.data < ate && v.duracaoMovimentoS > 0)
    .slice(-n)
    .map((v) => v.duracaoMovimentoS / (v.grelha.tMov[v.grelha.tMov.length - 1] || Infinity))
    .filter((x) => x > 0.8 && x < 1.5)
    .sort((a, b) => a - b);
  return fs.length ? fs[Math.floor(fs.length / 2)] : 1;
}

type LinhaSegmento = {
  comp: number;
  declive: number;
  classe: string;
  classeIdx: number;
  referenciaS: number | null;
  previstoS: number | null;
  necessarioS: number | null;
};

export type Zona = {
  nome: string;
  comp: number;
  desnivel: number;
  segmentos: number;
  referenciaS: number | null;
  previstoS: number | null;
  necessarioS: number | null;
};

function somar(nome: string, segs: LinhaSegmento[]): Zona {
  const soma = (f: (s: LinhaSegmento) => number | null) =>
    segs.every((s) => f(s) != null) ? segs.reduce((t, s) => t + (f(s) as number), 0) : null;
  return {
    nome,
    comp: segs.reduce((t, s) => t + s.comp, 0),
    desnivel: segs.reduce((t, s) => t + s.declive * s.comp, 0),
    segmentos: segs.length,
    referenciaS: soma((s) => s.referenciaS),
    previstoS: soma((s) => s.previstoS),
    necessarioS: soma((s) => s.necessarioS),
  };
}

/**
 * Tempos por zona de declive (as classes do §7.2, da descida mais forte para a subida mais
 * forte) e por setor (subidas > +1%, plano entre −1 e +1%, descidas < −1%).
 */
export function resumoPorZona(segmentos: LinhaSegmento[]) {
  const classes = [...new Set(segmentos.map((s) => s.classeIdx))].sort((a, b) => a - b);
  const zonas = classes.map((c) => {
    const segs = segmentos.filter((s) => s.classeIdx === c);
    return somar(segs[0].classe, segs);
  });
  const setores = [
    somar("Subidas", segmentos.filter((s) => s.declive > 0.01)),
    somar("Plano", segmentos.filter((s) => s.declive >= -0.01 && s.declive <= 0.01)),
    somar("Descidas", segmentos.filter((s) => s.declive < -0.01)),
  ].filter((z) => z.segmentos > 0);
  return { zonas, setores };
}

/**
 * Backtest (aceitação da fase 4): prevê uma prova real só com dados anteriores a `ate`,
 * usando o perfil de FC real dessa prova, e compara com o tempo em movimento real.
 */
export function backtestBtt(
  alvo: VoltaBtt,
  voltas: VoltaBtt[],
  zwift: SessaoZwift[],
  ate: string,
  massa: (data: string) => number,
  p: ParametrosBtt,
) {
  const prep = preparar(alvo, voltas, p);
  const perfil: Perfil = { nome: "FC real da prova", fc: alvo.segmentos.map((s) => s.fcMedia) };
  const r = preverBtt(
    prep,
    zwift,
    { ate, dataProva: alvo.data, alvoS: alvo.segmentos.reduce((t, s) => t + s.tempoMovS, 0), perfis: [perfil], refIds: [], referencia: null, massa, bootstrap: true },
    p,
  );
  const c = r.cenarios[0];
  // Compara-se com o tempo em movimento da prova medido da mesma forma (nos streams);
  // o do resumo do Strava fica ao lado, com o fator entre os dois.
  const real = alvo.segmentos.reduce((t, s) => t + s.tempoMovS, 0);
  const erro = (t: number | null) => (t != null ? (t - real) / real : null);
  return {
    prova: { id: alvo.id, nome: alvo.nome, data: alvo.data, distanciaM: alvo.grelha.d[alvo.grelha.d.length - 1] },
    ate,
    realS: real,
    realStravaS: alvo.duracaoMovimentoS,
    fatorMovimento: real > 0 ? alvo.duracaoMovimentoS / real : null,
    previstoS: c.hojeS,
    /** Intervalo de 80% (bootstrap + terreno) e se o tempo real ficou lá dentro. */
    p10S: r.hoje?.p10 ?? null,
    p90S: r.hoje?.p90 ?? null,
    dentroIntervalo: r.hoje ? real >= r.hoje.p10 && real <= r.hoje.p90 : null,
    aS: c.aS,
    aBrutoS: c.aBrutoS,
    bS: c.bS,
    erro: erro(c.hojeS),
    erroABruto: erro(c.aBrutoS),
    erroA: erro(c.aS),
    erroB: erro(c.bS),
    cobertura: r.cobertura,
    niveis: r.niveis,
    falta: r.falta,
    calibracao: r.calibracao,
    relacao: r.relacao,
    terreno: r.terreno,
    segmentos: r.segmentos.map((s, k) => ({
      dIni: s.dIni,
      comp: s.comp,
      declive: s.declive,
      classe: s.classe,
      nivel: s.nivel,
      fc: alvo.segmentos[k].fcMedia,
      realS: alvo.segmentos[k].tempoMovS,
      previstoS: s.previstoS,
    })),
  };
}

export type TipoSetor = "subida" | "plano" | "descida";

export type SetorContinuo = {
  numero: number;
  tipo: TipoSetor;
  dIni: number;
  comp: number;
  /** Declive médio (fração) = desnível líquido / comprimento. */
  declive: number;
  referenciaS: number | null;
  previstoS: number | null;
  necessarioS: number | null;
};

const tipoDe = (declive: number): TipoSetor => (declive > 0.01 ? "subida" : declive < -0.01 ? "descida" : "plano");

/**
 * Setores contínuos para o perfil: segmentos seguidos do mesmo tipo (subida > +1%, plano,
 * descida < −1%); os blocos com menos de `minM` juntam-se ao vizinho mais comprido e ficam
 * com o tipo do que tiver mais metros.
 */
export function setoresContinuos(segmentos: (LinhaSegmento & { dIni: number })[], minM = 1000): SetorContinuo[] {
  type Bloco = { segs: (LinhaSegmento & { dIni: number })[] };
  const comp = (b: Bloco) => b.segs.reduce((t, s) => t + s.comp, 0);
  const tipo = (b: Bloco): TipoSetor => {
    const m: Record<TipoSetor, number> = { subida: 0, plano: 0, descida: 0 };
    for (const s of b.segs) m[tipoDe(s.declive)] += s.comp;
    return (Object.keys(m) as TipoSetor[]).sort((x, y) => m[y] - m[x])[0];
  };
  const juntarIguais = (bs: Bloco[]) => {
    const out: Bloco[] = [];
    for (const b of bs) {
      const u = out[out.length - 1];
      if (u && tipo(u) === tipo(b)) u.segs.push(...b.segs);
      else out.push({ segs: [...b.segs] });
    }
    return out;
  };
  let blocos = juntarIguais(segmentos.map((s) => ({ segs: [s] })));
  while (blocos.length > 1) {
    let i = -1;
    for (let k = 0; k < blocos.length; k++) if (comp(blocos[k]) < minM && (i < 0 || comp(blocos[k]) < comp(blocos[i]))) i = k;
    if (i < 0) break;
    const viz = i === 0 ? 1 : i === blocos.length - 1 ? i - 1 : comp(blocos[i - 1]) >= comp(blocos[i + 1]) ? i - 1 : i + 1;
    const [a, b] = viz < i ? [viz, i] : [i, viz];
    blocos.splice(a, 2, { segs: [...blocos[a].segs, ...blocos[b].segs] });
    blocos = juntarIguais(blocos);
  }
  return blocos.map((b, k) => {
    const z = somar("", b.segs);
    return {
      numero: k + 1,
      tipo: tipo(b),
      dIni: b.segs[0].dIni,
      comp: z.comp,
      declive: z.comp > 0 ? z.desnivel / z.comp : 0,
      referenciaS: z.referenciaS,
      previstoS: z.previstoS,
      necessarioS: z.necessarioS,
    };
  });
}

/**
 * Setores a partir de limites escolhidos (metros desde o início): cada segmento entra no
 * setor onde começa; o tipo é o que tiver mais metros. Limites fora do percurso ignoram-se.
 */
export function setoresPorLimites(segmentos: (LinhaSegmento & { dIni: number })[], limites: number[]): SetorContinuo[] {
  if (segmentos.length === 0) return [];
  const fim = segmentos[segmentos.length - 1].dIni + segmentos[segmentos.length - 1].comp;
  const cortes = [...new Set(limites.filter((l) => l > segmentos[0].dIni && l < fim))].sort((a, b) => a - b);
  const grupos: (LinhaSegmento & { dIni: number })[][] = Array.from({ length: cortes.length + 1 }, () => []);
  for (const s of segmentos) grupos[cortes.filter((c) => s.dIni >= c).length].push(s);
  return grupos
    .filter((g) => g.length > 0)
    .map((g, k) => {
      const z = somar("", g);
      const m: Record<TipoSetor, number> = { subida: 0, plano: 0, descida: 0 };
      for (const s of g) m[tipoDe(s.declive)] += s.comp;
      return {
        numero: k + 1,
        tipo: (Object.keys(m) as TipoSetor[]).sort((x, y) => m[y] - m[x])[0],
        dIni: g[0].dIni,
        comp: z.comp,
        declive: z.comp > 0 ? z.desnivel / z.comp : 0,
        referenciaS: z.referenciaS,
        previstoS: z.previstoS,
        necessarioS: z.necessarioS,
      };
    });
}

// ---------------------------------------------------------------------------
// Trechos equivalentes nos treinos
// ---------------------------------------------------------------------------

export type OpcoesEquivalentes = {
  /** Semanas de treinos a procurar antes da data. */
  semanas: number;
  /** Diferença máxima de declive médio nas subidas (fração) e no resto. */
  tolDecliveSubida: number;
  tolDeclive: number;
  /** No plano e nas descidas, a sinuosidade do trecho tem de ficar a ±esta fração da do setor. */
  tolSinuosidade: number;
  /** Quantos melhores trechos (no máximo um por volta) entram na mediana. */
  top: number;
  /** Voltas com trecho equivalente necessárias, antes e agora, para medir a evolução de um setor. */
  minVoltas: number;
};

export type TrechoEquivalente = {
  voltaId: number;
  data: string;
  nome: string;
  dIni: number;
  tempoS: number;
  declive: number;
  fcMedia: number | null;
};

/**
 * Para cada setor do percurso, os trechos dos treinos recentes com o mesmo comprimento e
 * o mesmo declive médio (em qualquer ponto de qualquer volta): o melhor de cada volta e a
 * mediana dos `top` melhores como tempo de hoje nesse setor. Trechos com GPS suspeito ficam
 * de fora; no plano e nas descidas exige-se também uma sinuosidade parecida (terreno).
 */
export function trechosEquivalentes(
  alvo: VoltaBtt,
  setores: { numero: number; dIni: number; comp: number; declive: number }[],
  voltas: VoltaBtt[],
  ate: string,
  o: OpcoesEquivalentes,
) {
  const recentes = voltas.filter((v) => !v.excluida && v.id !== alvo.id && v.data < ate && diasDesde(v.data, ate) <= o.semanas * 7);
  const passo = alvo.grelha.passoM;
  return setores.map((s) => {
    const n = Math.max(2, Math.round(s.comp / passo));
    const i0 = Math.round(s.dIni / passo);
    const sinAlvo = sinuosidadeTroco(alvo.grelha, i0, Math.min(alvo.grelha.d.length - 1, i0 + n));
    const tol = s.declive > 0.01 ? o.tolDecliveSubida : o.tolDeclive;
    const terreno = s.declive <= 0.01 && sinAlvo != null && sinAlvo > 0;
    const melhores: TrechoEquivalente[] = [];
    let candidatos = 0;
    for (const v of recentes) {
      const g = v.grelha;
      // Passos com GPS suspeito acumulados, para saber num instante se uma janela os tem.
      const susp = [0];
      for (let k = 0; k < g.d.length - 1; k++) susp.push(susp[k] + (g.gpsSuspeito?.[k] ? 1 : 0));
      let melhor: TrechoEquivalente | null = null;
      for (let i = 0; i + n < g.d.length; i++) {
        const j = i + n;
        const decl = (g.alt[j] - g.alt[i]) / (g.d[j] - g.d[i]);
        if (Math.abs(decl - s.declive) > tol || susp[j] - susp[i] > 0) continue;
        const t = g.tMov[j] - g.tMov[i];
        if (!(t > 0)) continue;
        if (terreno) {
          const sin = sinuosidadeTroco(g, i, j);
          if (sin == null || Math.abs(sin - (sinAlvo as number)) > o.tolSinuosidade * (sinAlvo as number)) continue;
        }
        candidatos++;
        if (!melhor || t < melhor.tempoS) {
          const e = estatisticasTroco(g, i, j, 0);
          melhor = { voltaId: v.id, data: v.data, nome: v.nome, dIni: g.d[i], tempoS: t, declive: decl, fcMedia: e.fcMedia };
        }
      }
      if (melhor) melhores.push(melhor);
    }
    melhores.sort((a, b) => a.tempoS - b.tempoS);
    const topo = melhores.slice(0, o.top).map((m) => m.tempoS);
    return {
      numero: s.numero,
      candidatos,
      voltas: melhores.length,
      melhores: melhores.slice(0, o.top),
      estimadoS: topo.length ? mediana(topo) : null,
    };
  });
}
