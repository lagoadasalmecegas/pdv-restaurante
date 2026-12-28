'use strict';
/* Modelos de negócio: taxa de serviço, mesas e um cardápio de EXEMPLO (os preços são só ponto de partida). */
const P = (cat, name, price, o = {}) => ({ cat, name, price, ...o });
const bar = { setor: 'bar' }, semPrep = { setor: '' };
const bebidas = [
  P('Bebidas', 'Refrigerante lata', 7, bar), P('Bebidas', 'Água mineral', 4, bar), P('Bebidas', 'Suco natural', 9, bar), P('Bebidas', 'Cerveja long neck', 12, bar),
];

const PRESETS = {
  hamburgueria: {
    nome: 'Hamburgueria', desc: 'Lanches com adicionais e retiradas, batata e bebidas.', taxa: 0, mesas: ['Mesa', 10],
    menu: [
      P('Lanches', 'X-Burger', 26, { extras: [{ n: 'Bacon', p: 4 }, { n: 'Queijo extra', p: 3 }, { n: 'Ovo', p: 2.5 }], sem: ['Cebola', 'Tomate', 'Picles'] }),
      P('Lanches', 'X-Bacon', 32, { extras: [{ n: 'Bacon', p: 4 }, { n: 'Queijo extra', p: 3 }, { n: 'Ovo', p: 2.5 }], sem: ['Cebola', 'Tomate', 'Picles'] }),
      P('Lanches', 'X-Salada', 28, { extras: [{ n: 'Bacon', p: 4 }, { n: 'Ovo', p: 2.5 }], sem: ['Cebola', 'Tomate', 'Alface'] }),
      P('Acompanhamentos', 'Batata frita', 18, { extras: [{ n: 'Cheddar e bacon', p: 6 }] }),
      P('Acompanhamentos', 'Onion rings', 20), ...bebidas,
      P('Sobremesas', 'Brownie', 14, semPrep),
    ],
  },
  pizzaria: {
    nome: 'Pizzaria', desc: 'Pizzas por tamanho com meio a meio, borda recheada e bebidas.', taxa: 10, mesas: ['Mesa', 12],
    menu: [
      ...['Mussarela', 'Calabresa', 'Portuguesa', 'Frango com catupiry', 'Quatro queijos'].map((n, i) => P('Pizzas', n, 35 + i * 2, { tamanhos: [{ n: 'Broto', p: 35 + i * 2, k: 0.6 }, { n: 'Média', p: 50 + i * 3, k: 1 }, { n: 'Grande', p: 65 + i * 4, k: 1.5 }], meio: true, extras: [{ n: 'Borda de catupiry', p: 8 }, { n: 'Borda de cheddar', p: 8 }], sem: ['Cebola', 'Azeitona'] })),
      P('Bebidas', 'Refrigerante 2L', 14, bar), P('Bebidas', 'Suco natural', 9, bar), P('Bebidas', 'Cerveja long neck', 12, bar), P('Bebidas', 'Água mineral', 4, bar),
    ],
  },
  restaurante: {
    nome: 'Restaurante / self-service', desc: 'Prato por quilo, pratos executivos, sobremesas e bebidas.', taxa: 10, mesas: ['Mesa', 15],
    menu: [
      P('Self-service', 'Prato por quilo', 69.9, { peso: true }),
      P('Pratos', 'Prato executivo de frango', 28, { sem: ['Salada', 'Farofa'] }), P('Pratos', 'Prato executivo de carne', 32, { sem: ['Salada', 'Farofa'] }), P('Pratos', 'Peixe grelhado', 42),
      P('Sobremesas', 'Pudim', 10, semPrep), P('Sobremesas', 'Mousse de maracujá', 10, semPrep), ...bebidas,
    ],
  },
  barraca: {
    nome: 'Barraca de praia', desc: 'Ombrelones numerados, petiscos, porções e bebidas geladas.', taxa: 10, mesas: ['Ombrelone', 20],
    menu: [
      P('Petiscos', 'Porção de peixe frito', 55, { sem: ['Pimenta'] }), P('Petiscos', 'Camarão ao alho', 79), P('Petiscos', 'Caldinho de feijão', 14), P('Petiscos', 'Batata frita', 28),
      P('Bebidas', 'Água de coco', 8, bar), P('Bebidas', 'Cerveja long neck', 12, bar), P('Bebidas', 'Cerveja litrão', 20, bar), P('Bebidas', 'Caipirinha', 18, { setor: 'bar', extras: [{ n: 'Dose dupla', p: 8 }] }),
      P('Bebidas', 'Refrigerante lata', 7, bar), P('Bebidas', 'Água mineral', 4, bar),
    ],
  },
  espetaria: {
    nome: 'Espetaria / churrasco', desc: 'Espetos, churrasco por quilo, acompanhamentos e bebidas.', taxa: 10, mesas: ['Mesa', 12],
    menu: [
      P('Espetos', 'Espeto de carne', 12, { sem: ['Farofa', 'Vinagrete'] }), P('Espetos', 'Espeto de frango', 10, { sem: ['Farofa', 'Vinagrete'] }), P('Espetos', 'Espeto de queijo coalho', 11), P('Espetos', 'Espeto de linguiça', 10),
      P('Churrasco', 'Churrasco por quilo', 89.9, { peso: true }),
      P('Acompanhamentos', 'Farofa', 8), P('Acompanhamentos', 'Vinagrete', 8), P('Acompanhamentos', 'Mandioca frita', 18), ...bebidas,
    ],
  },
  lanchonete: {
    nome: 'Lanchonete / cafeteria', desc: 'Salgados, sanduíches, café e sucos.', taxa: 0, mesas: ['Mesa', 8],
    menu: [
      P('Salgados', 'Coxinha', 7, semPrep), P('Salgados', 'Pastel de queijo', 9), P('Salgados', 'Empada', 7, semPrep),
      P('Sanduíches', 'Misto quente', 12, { sem: ['Presunto'] }), P('Sanduíches', 'Sanduíche natural', 15),
      P('Bebidas', 'Café expresso', 5, bar), P('Bebidas', 'Cappuccino', 9, bar), P('Bebidas', 'Suco natural', 9, bar), P('Bebidas', 'Refrigerante lata', 7, bar),
      P('Sobremesas', 'Bolo no pote', 12, semPrep),
    ],
  },
};
module.exports = { PRESETS };
