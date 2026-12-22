"use strict";

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.sequelize.transaction(async transaction => {
      for (const [name, type, defaultValue] of [
        ["autoRecord", Sequelize.BOOLEAN, false],
        ["recordBefore", Sequelize.INTEGER, 0],
        ["recordAfter", Sequelize.INTEGER, 0],
        ["lastRecordingKey", Sequelize.STRING, null],
      ]) {
        await queryInterface.addColumn("ScheduleSlots", name,
          { type, allowNull: defaultValue === null, defaultValue }, { transaction });
      }
    });
  },
  async down(queryInterface) {
    await queryInterface.sequelize.transaction(async transaction => {
      for (const name of ["lastRecordingKey", "recordAfter", "recordBefore", "autoRecord"]) {
        await queryInterface.removeColumn("ScheduleSlots", name, { transaction });
      }
    });
  },
};
