/**
 * course.service.js (client) — Course catalog API calls
 *
 * NOTE: assignCourseFaculty, unassignCourseFaculty, getMyCourses have been
 *       removed. Faculty assignment is now via courseOffering.service.js.
 */
import api from '../api/axios';

export const getCourses = async (departmentId = null) => {
  const url = departmentId ? `/courses?department=${departmentId}` : '/courses';
  const { data } = await api.get(url);
  return data.data; // { courses }
};
