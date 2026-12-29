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
    nome: 'Restaurante', desc: 'Pratos à la carte, entradas, sobremesas e bebidas.', taxa: 10, mesas: ['Mesa', 15],
    menu: [
      P('Entradas', 'Caldo de peixe', 16), P('Entradas', 'Pastel de camarão (6 un)', 32), P('Entradas', 'Salada da casa', 24, { sem: ['Cebola', 'Tomate'] }),
      P('Pratos', 'Filé à parmegiana', 58, { sem: ['Queijo', 'Molho'] }), P('Pratos', 'Frango grelhado', 39, { sem: ['Salada'] }), P('Pratos', 'Carne de sol com baião', 62), P('Pratos', 'Risoto de camarão', 72),
      P('Peixes', 'Peixe frito com baião', 68, { sem: ['Pimenta', 'Vinagrete'] }), P('Peixes', 'Moqueca para dois', 129),
      P('Infantil', 'Prato infantil', 28, { sem: ['Feijão', 'Salada'] }), P('Acompanhamentos', 'Arroz', 12), P('Acompanhamentos', 'Batata frita', 22),
      P('Sobremesas', 'Pudim', 12, semPrep), P('Sobremesas', 'Cartola', 18), ...bebidas,
    ],
  },
  selfservice: {
    nome: 'Self-service', desc: 'Comida por quilo, marmita, prato feito e bebidas.', taxa: 0, mesas: ['Mesa', 15],
    menu: [
      P('Self-service', 'Prato por quilo', 69.9, { peso: true }),
      P('Pratos', 'Prato executivo de frango', 28, { sem: ['Salada', 'Farofa'] }), P('Pratos', 'Prato executivo de carne', 32, { sem: ['Salada', 'Farofa'] }), P('Marmitas', 'Marmita', 22, { tamanhos: [{ n: 'Pequena', p: 18, k: 0.7 }, { n: 'Média', p: 22, k: 1 }, { n: 'Grande', p: 27, k: 1.3 }] }),
      P('Sobremesas', 'Pudim', 10, semPrep), P('Sobremesas', 'Mousse de maracujá', 10, semPrep), ...bebidas,
    ],
  },
  bar: {
    nome: 'Bar e petiscaria', desc: 'Porções, cervejas, doses e drinks.', taxa: 10, mesas: ['Mesa', 15],
    menu: [
      P('Porções', 'Batata com queijo e bacon', 38, { sem: ['Bacon'] }), P('Porções', 'Isca de peixe', 45), P('Porções', 'Calabresa acebolada', 34, { sem: ['Cebola'] }), P('Porções', 'Tábua de frios', 59), P('Porções', 'Torresmo', 32),
      P('Cervejas', 'Cerveja 600 ml', 16, bar), P('Cervejas', 'Cerveja long neck', 12, bar), P('Cervejas', 'Chope', 11, { setor: 'bar', tamanhos: [{ n: '300 ml', p: 11, k: 1 }, { n: '500 ml', p: 16, k: 1.7 }] }),
      P('Drinks', 'Caipirinha', 18, { setor: 'bar', extras: [{ n: 'Dose dupla', p: 8 }] }), P('Drinks', 'Gin tônica', 28, bar), P('Doses', 'Cachaça', 8, bar), P('Doses', 'Whisky', 22, bar),
      P('Sem álcool', 'Refrigerante lata', 7, bar), P('Sem álcool', 'Água mineral', 4, bar),
    ],
  },
  acai: {
    nome: 'Açaí e sorveteria', desc: 'Copos por tamanho com adicionais.', taxa: 0, mesas: ['Mesa', 8],
    menu: [
      P('Açaí', 'Açaí no copo', 14, { tamanhos: [{ n: '300 ml', p: 14, k: 1 }, { n: '500 ml', p: 19, k: 1.6 }, { n: '700 ml', p: 25, k: 2.3 }], extras: [{ n: 'Leite em pó', p: 2 }, { n: 'Granola', p: 2 }, { n: 'Banana', p: 2 }, { n: 'Morango', p: 4 }, { n: 'Creme de avelã', p: 5 }], sem: ['Leite condensado'] }),
      P('Açaí', 'Açaí por quilo', 59.9, { peso: true }),
      P('Sorvetes', 'Casquinha', 7, { extras: [{ n: 'Bola extra', p: 5 }] }), P('Sorvetes', 'Sundae', 16), P('Sorvetes', 'Milk-shake', 18, { tamanhos: [{ n: '300 ml', p: 18, k: 1 }, { n: '500 ml', p: 24, k: 1.6 }] }),
      P('Bebidas', 'Água mineral', 4, bar), P('Bebidas', 'Refrigerante lata', 7, bar),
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
    nome: 'Espetaria e churrasco', desc: 'Espetos, churrasco por quilo, acompanhamentos e bebidas.', taxa: 10, mesas: ['Mesa', 12],
    menu: [
      P('Espetos', 'Espeto de carne', 12, { sem: ['Farofa', 'Vinagrete'] }), P('Espetos', 'Espeto de frango', 10, { sem: ['Farofa', 'Vinagrete'] }), P('Espetos', 'Espeto de queijo coalho', 11), P('Espetos', 'Espeto de linguiça', 10),
      P('Churrasco', 'Churrasco por quilo', 89.9, { peso: true }),
      P('Acompanhamentos', 'Farofa', 8), P('Acompanhamentos', 'Vinagrete', 8), P('Acompanhamentos', 'Mandioca frita', 18), ...bebidas,
    ],
  },
  lanchonete: {
    nome: 'Lanchonete e cafeteria', desc: 'Salgados, sanduíches, café e sucos.', taxa: 0, mesas: ['Mesa', 8],
    menu: [
      P('Salgados', 'Coxinha', 7, semPrep), P('Salgados', 'Pastel de queijo', 9), P('Salgados', 'Empada', 7, semPrep),
      P('Sanduíches', 'Misto quente', 12, { sem: ['Presunto'] }), P('Sanduíches', 'Sanduíche natural', 15),
      P('Bebidas', 'Café expresso', 5, bar), P('Bebidas', 'Cappuccino', 9, bar), P('Bebidas', 'Suco natural', 9, bar), P('Bebidas', 'Refrigerante lata', 7, bar),
      P('Sobremesas', 'Bolo no pote', 12, semPrep),
    ],
  },
};
module.exports = { PRESETS };
