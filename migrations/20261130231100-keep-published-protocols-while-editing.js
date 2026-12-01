'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('TreatmentProtocols', 'active_version', {
      type: Sequelize.INTEGER.UNSIGNED,
      allowNull: true,
    });
    await queryInterface.addColumn('TreatmentProtocols', 'active_treatment_ids', {
      type: Sequelize.JSON,
      allowNull: true,
    });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('TreatmentProtocols', 'active_treatment_ids');
    await queryInterface.removeColumn('TreatmentProtocols', 'active_version');
  },
};
