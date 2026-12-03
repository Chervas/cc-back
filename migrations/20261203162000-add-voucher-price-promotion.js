'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    const columns = await queryInterface.describeTable('TreatmentPrograms');
    if (!columns.price_promotion) {
      await queryInterface.addColumn('TreatmentPrograms', 'price_promotion', { type: Sequelize.JSON, allowNull: true });
    }
  },
  async down() {
    throw new Error('La reversión de la aplicación debe conservar las promociones guardadas.');
  },
};
